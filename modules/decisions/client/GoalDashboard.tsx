import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { Role, Subject } from "@open-workspace/core/access";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useDecisionIdentity } from "@open-workspace/client-core/decision-identity";
import { useT } from "@open-workspace/client-core/i18n";
import { displayDate } from "@open-workspace/client-core/model";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import {
  AppWindow,
  ArrowLeft,
  Building,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheckBig,
  Clock3,
  Copy,
  FactCheck,
  FileText,
  Flag,
  Link as LinkIcon,
  ListChecks,
  Plus,
  Radar,
  RotateCw,
  Share2,
  Slideshow,
  Target,
  TriangleAlert,
  UserPlus,
  Users,
  X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { passageAnchorHref } from "@open-workspace/core/anchors";
import {
  GOAL_BINDING_ROLES,
  type DecisionGoalRecord,
  type DecisionGoalRole,
  type GoalAdvisorFinding,
  type GoalBinding,
  type GoalBindingRole,
  type GoalReportArtifact,
  type GoalReportFormat,
  type GoalShareGrantView,
  type GoalWatch,
} from "@open-workspace/core/decision-goals";
import type { DecisionRecord } from "@open-workspace/core/decisions";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { decisionsApi } from "./api";
import { goalApi, type DecisionGoalListScope, type TeamMemberSummary } from "./goal-api";

/*
 * Ultra-Clean Single-Screen Executive Decision Goal Workspace (ADR 0117).
 *
 * Compact hero header (avatar stack + Share, Generate briefing modal, Archive)
 * above a 2-column, 3-block executive layout:
 *   1. Advisor focus (left top — high-risk & AI Advisor insights, merged tamper alerts, quiet/resolved folded)
 *   2. Decision & approval chain (left bottom — Decisions + Drive lock snapshots + OA Approvals)
 *   3. Files & briefings (right rail — linked files with inline tamper status + generated briefings)
 */

const APPROVAL_REQUEST_TYPE = ["approvals", "request"].join(".");
const DEPARTMENT_SUBJECT_KIND = ["organization", "department"].join(".") as `${string}.${string}`;

interface DirectoryPerson {
  id: string;
  name: string;
  email?: string;
}

interface DirectoryGroup {
  id: string;
  name: string;
}

interface DirectoryDepartment {
  id: string;
  name: string;
  displayPath?: string;
}

interface DriveFileSummary {
  id: string;
  name: string;
  kind?: string;
}

interface ApprovalTemplateSummary {
  id: string;
  name: string;
  description?: string;
  status?: string;
  formSchema?: { fields?: Array<{ id: string; label?: string; type?: string; required?: boolean }> };
}

interface LiveOaApproval {
  id: string;
  title: string;
  status: string;
  href: string;
  updatedAt?: string | number;
}

function formatWhen(value: string | number | undefined, locale: string): string {
  if (value === undefined || value === "") return "";
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return String(value);
  return displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" });
}

function bindingHref(binding: GoalBinding): string | undefined {
  const { type, id } = binding.resource;
  if (type === FILE_RESOURCE || type === "file") {
    if (binding.pinnedNativeRevision !== undefined || binding.pinnedRevision) {
      const params = new URLSearchParams({ viewSnapshot: "1" });
      if (binding.pinnedNativeRevision !== undefined) params.set("nativeRevision", String(binding.pinnedNativeRevision));
      if (binding.pinnedRevision) params.set("revision", binding.pinnedRevision);
      return `#/file/${encodeURIComponent(id)}?${params.toString()}`;
    }
    return `#/file/${encodeURIComponent(id)}`;
  }
  if (type === APPROVAL_REQUEST_TYPE) return `#/approvals/requests/${encodeURIComponent(id)}`;
  if (type === ["meet", "meeting"].join(".")) return `#/meet/m/${encodeURIComponent(id)}`;
  if (type === ["chat", "conversation"].join(".")) return `#/chat/c/${encodeURIComponent(id)}`;
  if (type === ["sites", "site"].join(".")) return `#/sites/${encodeURIComponent(id)}`;
  return undefined;
}

function severityBadgeClass(severity: GoalAdvisorFinding["severity"]): string {
  if (severity === "high") return "dg-badge dg-badge-danger";
  if (severity === "warning") return "dg-badge dg-badge-warn";
  return "dg-badge dg-badge-neutral";
}

function goalStateBadgeClass(state: DecisionGoalRecord["state"]): string {
  if (state === "active") return "dg-badge dg-badge-ok";
  if (state === "archived") return "dg-badge dg-badge-neutral";
  return "dg-badge dg-badge-danger";
}

function decisionStateBadgeClass(state: DecisionRecord["state"]): string {
  if (state === "decided" || state === "done" || state === "reviewed") return "dg-badge dg-badge-ok";
  if (state === "carrying_out") return "dg-badge dg-badge-warn";
  if (state === "ready") return "dg-badge dg-badge-primary";
  if (state === "withdrawn") return "dg-badge dg-badge-danger";
  return "dg-badge dg-badge-neutral";
}

function oaApprovalBadgeClass(status: string): string {
  if (status === "approved") return "dg-badge dg-badge-ok";
  if (status === "declined" || status === "returned" || status === "expired") return "dg-badge dg-badge-danger";
  if (status === "pending") return "dg-badge dg-badge-warn";
  return "dg-badge dg-badge-neutral";
}

function watchStatusBadgeClass(status: GoalWatch["status"]): string {
  if (status === "triggered") return "dg-badge dg-badge-danger";
  if (status === "watching") return "dg-badge dg-badge-ok";
  return "dg-badge dg-badge-neutral";
}

function ReportFormatIcon({ format }: { format: GoalReportFormat }) {
  if (format === "site") return <AppWindow size={16} aria-hidden />;
  if (format === "slide") return <Slideshow size={16} aria-hidden />;
  return <FileText size={16} aria-hidden />;
}

function watchMatchesBinding(watch: GoalWatch, binding: GoalBinding): boolean {
  const target = watch.target ?? {};
  const targetFileId = typeof target.fileId === "string" ? target.fileId : undefined;
  const targetResId = typeof target.resourceId === "string" ? target.resourceId : undefined;
  if (targetFileId && targetFileId === binding.resource.id) return true;
  if (targetResId && targetResId === binding.resource.id) return true;
  return false;
}

async function fetchDirectoryCatalog(): Promise<{
  people: DirectoryPerson[];
  groups: DirectoryGroup[];
  departments: DirectoryDepartment[];
}> {
  const [rawMembers, rawGroups, rawDepts] = await Promise.all([
    callCapability<
      | { user?: { id: string; name: string; email?: string }; id?: string; userId?: string; name?: string; email?: string }[]
      | { members?: { user?: { id: string; name: string; email?: string }; id?: string; userId?: string; name?: string; email?: string }[] }
    >("organization.member.list", {}).catch(() => []),
    callCapability<DirectoryGroup[]>("organization.group.list", {}).catch(() => []),
    callCapability<{ departments?: DirectoryDepartment[] }>("organization.department.list", { includeArchived: false }).catch(() => ({ departments: [] })),
  ]);
  const memberList = Array.isArray(rawMembers) ? rawMembers : (rawMembers?.members ?? []);
  const people = memberList
    .map((m) => ({
      id: m.user?.id ?? m.id ?? m.userId ?? "",
      name: m.user?.name ?? m.name ?? m.id ?? m.userId ?? "",
      email: m.user?.email ?? m.email,
    }))
    .filter((m) => Boolean(m.id))
    .sort((a, b) => a.name.localeCompare(b.name));
  const groups = (Array.isArray(rawGroups) ? rawGroups : []).sort((a, b) => a.name.localeCompare(b.name));
  const departments = (rawDepts?.departments ?? []).sort((a, b) => (a.displayPath || a.name).localeCompare(b.displayPath || b.name));
  return { people, groups, departments };
}

export function CreateGoalModal({
  workspaceId,
  onClose,
  onCreated,
}: {
  workspaceId: string;
  onClose: () => void;
  onCreated: (goal: DecisionGoalRecord) => void;
}) {
  const t = useT();
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [deadline, setDeadline] = useState("");
  const [deciderIds, setDeciderIds] = useState("");
  const [contributorIds, setContributorIds] = useState("");
  const [observerIds, setObserverIds] = useState("");
  const [primaryFileId, setPrimaryFileId] = useState("");
  const [primaryFileTitle, setPrimaryFileTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) return;
    setSubmitting(true);
    setError("");
    try {
      const participants: Array<{ userId: string; role: DecisionGoalRole }> = [];
      for (const uid of deciderIds.split(",").map((s) => s.trim()).filter(Boolean)) {
        participants.push({ userId: uid, role: "decider" });
      }
      for (const uid of contributorIds.split(",").map((s) => s.trim()).filter(Boolean)) {
        participants.push({ userId: uid, role: "contributor" });
      }
      for (const uid of observerIds.split(",").map((s) => s.trim()).filter(Boolean)) {
        participants.push({ userId: uid, role: "observer" });
      }
      const bindings = primaryFileId.trim()
        ? [{
            resource: { workspace: workspaceId, type: FILE_RESOURCE, id: primaryFileId.trim() },
            bindingRole: "primary_artifact" as GoalBindingRole,
            ...(primaryFileTitle.trim() ? { title: primaryFileTitle.trim() } : {}),
          }]
        : [];
      const created = await goalApi.createGoal({
        title: title.trim(),
        ...(summary.trim() ? { summary: summary.trim() } : {}),
        ...(deadline ? { deadlineAt: new Date(deadline).toISOString() } : {}),
        participants,
        bindings,
      });
      onCreated(created);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section className="dg-card" style={{ marginBottom: "24px" }} data-testid="create-goal-modal" role="dialog" aria-label={t("decisions.goals.createHeading")}>
      <div className="dg-card-head">
        <h2 className="dg-card-heading">
          <Flag size={18} aria-hidden />
          <span>{t("decisions.goals.createHeading")}</span>
        </h2>
        <button type="button" className="dg-btn dg-btn-sm dg-btn-ghost" onClick={onClose} aria-label={t("decisions.goals.cancel")}>
          <X size={16} aria-hidden />
        </button>
      </div>
      <p className="dg-item-meta">{t("decisions.goals.createLead")}</p>
      {error && <p className="dc-error" role="alert" data-testid="create-goal-error">{error}</p>}
      <form className="dc-form" onSubmit={(e) => void handleSubmit(e)}>
        <label className="dc-field">
          <span>{t("decisions.goals.titleLabel")}</span>
          <input
            type="text"
            required
            value={title}
            placeholder={t("decisions.goals.titlePlaceholder")}
            data-testid="create-goal-title-input"
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <label className="dc-field">
          <span>{t("decisions.goals.summaryLabel")}</span>
          <textarea
            rows={2}
            value={summary}
            placeholder={t("decisions.goals.summaryPlaceholder")}
            data-testid="create-goal-summary-input"
            onChange={(e) => setSummary(e.target.value)}
          />
        </label>
        <div className="dc-grid-2">
          <label className="dc-field">
            <span>{t("decisions.goals.deadlineLabel")}</span>
            <input type="datetime-local" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
          </label>
          <label className="dc-field">
            <span>{t("decisions.goals.decidersLabel")}</span>
            <input
              type="text"
              value={deciderIds}
              placeholder={t("decisions.goals.userIdsHint")}
              data-testid="create-goal-deciders-input"
              onChange={(e) => setDeciderIds(e.target.value)}
            />
          </label>
        </div>
        <div className="dc-grid-2">
          <label className="dc-field">
            <span>{t("decisions.goals.contributorsLabel")}</span>
            <input
              type="text"
              value={contributorIds}
              placeholder={t("decisions.goals.userIdsHint")}
              data-testid="create-goal-contributors-input"
              onChange={(e) => setContributorIds(e.target.value)}
            />
          </label>
          <label className="dc-field">
            <span>{t("decisions.goals.observersLabel")}</span>
            <input
              type="text"
              value={observerIds}
              placeholder={t("decisions.goals.userIdsHint")}
              onChange={(e) => setObserverIds(e.target.value)}
            />
          </label>
        </div>
        <div className="dc-grid-2">
          <label className="dc-field">
            <span>{t("decisions.goals.primaryFileIdLabel")}</span>
            <input
              type="text"
              value={primaryFileId}
              placeholder={t("decisions.goals.primaryFileIdPlaceholder")}
              data-testid="create-goal-file-input"
              onChange={(e) => setPrimaryFileId(e.target.value)}
            />
          </label>
          <label className="dc-field">
            <span>{t("decisions.goals.primaryFileTitleLabel")}</span>
            <input
              type="text"
              value={primaryFileTitle}
              placeholder={t("decisions.goals.primaryFileTitlePlaceholder")}
              onChange={(e) => setPrimaryFileTitle(e.target.value)}
            />
          </label>
        </div>
        <div className="dc-row">
          <button type="submit" className="dc-primary dg-btn" disabled={submitting || !title.trim()} data-testid="create-goal-submit-btn">
            {submitting ? t("decisions.goals.creating") : t("decisions.goals.createSubmit")}
          </button>
          <button type="button" className="dg-btn dg-btn-ghost" onClick={onClose}>{t("decisions.goals.cancel")}</button>
        </div>
      </form>
    </section>
  );
}

function ShareGoalModal({
  goal,
  shares,
  isOwner,
  busy,
  onGrantShare,
  onRevokeShare,
  onCopyLink,
  onClose,
}: {
  goal: DecisionGoalRecord;
  shares: GoalShareGrantView[];
  isOwner: boolean;
  busy: boolean;
  onGrantShare: (subject: Subject, role: Role) => Promise<void>;
  onRevokeShare: (subject: Subject) => Promise<void>;
  onCopyLink: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [tab, setTab] = useState<"user" | "group" | "department">("user");
  const [catalog, setCatalog] = useState<{
    people: DirectoryPerson[];
    groups: DirectoryGroup[];
    departments: DirectoryDepartment[];
  }>({ people: [], groups: [], departments: [] });
  const [selectedId, setSelectedId] = useState("");
  const [selectedRole, setSelectedRole] = useState<Role>("viewer");

  useEffect(() => {
    void fetchDirectoryCatalog().then(setCatalog);
  }, []);

  const groupNameById = new Map(catalog.groups.map((g) => [g.id, g.name]));
  const deptNameById = new Map(catalog.departments.map((d) => [d.id, d.displayPath || d.name]));
  const existingUsers = new Set(goal.participants.map((p) => p.userId));
  const userCandidates = catalog.people.filter((p) => !existingUsers.has(p.id));

  async function handleGrant(event: FormEvent) {
    event.preventDefault();
    const id = selectedId.trim();
    if (!id) return;
    const subject: Subject =
      tab === "user"
        ? { kind: "user", id }
        : tab === "group"
          ? { kind: "group", id }
          : { kind: DEPARTMENT_SUBJECT_KIND, id };
    await onGrantShare(subject, selectedRole);
    setSelectedId("");
  }

  const groupAndDeptShares = shares.filter((s) => s.subject.kind !== "user");

  function coreRoleLabel(role: Role): string {
    if (role === "editor" || role === "manager") return t("decisions.goals.shareRoleEditor");
    if (role === "commenter") return t("decisions.goals.shareRoleCommenter");
    return t("decisions.goals.shareRoleViewer");
  }

  return (
    <div className="dg-modal-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dg-modal" role="dialog" aria-modal="true" aria-label={t("decisions.goals.shareHeading")} data-testid="goal-share-modal">
        <div className="dg-modal-head">
          <h2 className="dg-card-heading">
            <Share2 size={18} aria-hidden />
            <span>{t("decisions.goals.shareHeading")}</span>
          </h2>
          <button type="button" className="dg-btn dg-btn-sm dg-btn-ghost" onClick={onClose} aria-label={t("decisions.goals.cancel")}>
            <X size={16} aria-hidden />
          </button>
        </div>
        <p className="dg-item-meta">{t("decisions.goals.shareLead")}</p>

        {isOwner && goal.state === "active" && (
          <form className="dg-inline-form" onSubmit={(e) => void handleGrant(e)}>
            <div className="dg-segmented" style={{ alignSelf: "flex-start" }}>
              {(["user", "group", "department"] as const).map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className={tab === kind ? "dg-seg-active" : undefined}
                  data-testid={`goal-share-tab-${kind}`}
                  onClick={() => { setTab(kind); setSelectedId(""); }}
                >
                  {kind === "user"
                    ? t("decisions.goals.shareTabUser")
                    : kind === "group"
                      ? t("decisions.goals.shareTabGroup")
                      : t("decisions.goals.shareTabDepartment")}
                </button>
              ))}
            </div>

            <div className="dg-inline-form-row">
              {tab === "user" ? (
                userCandidates.length > 0 ? (
                  <SelectControl
                    className="dg-select"
                    value={selectedId}
                    aria-label={t("decisions.goals.sharePersonLabel")}
                    data-testid="goal-share-person-select"
                    onChange={(e) => setSelectedId(e.target.value)}
                  >
                    <option value="">{t("decisions.goals.shareSelectPerson")}</option>
                    {userCandidates.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}{c.email ? ` (${c.email})` : ""}
                      </option>
                    ))}
                  </SelectControl>
                ) : (
                  <input
                    type="text"
                    className="dg-input"
                    value={selectedId}
                    placeholder={t("decisions.goals.addParticipantPlaceholder")}
                    data-testid="goal-share-person-input"
                    onChange={(e) => setSelectedId(e.target.value)}
                  />
                )
              ) : tab === "group" ? (
                <SelectControl
                  className="dg-select"
                  value={selectedId}
                  aria-label={t("decisions.goals.shareTabGroup")}
                  data-testid="goal-share-group-select"
                  onChange={(e) => setSelectedId(e.target.value)}
                >
                  <option value="">{t("decisions.goals.shareSelectGroup")}</option>
                  {catalog.groups.map((g) => (
                    <option key={g.id} value={g.id}>{g.name}</option>
                  ))}
                </SelectControl>
              ) : (
                <SelectControl
                  className="dg-select"
                  value={selectedId}
                  aria-label={t("decisions.goals.shareTabDepartment")}
                  data-testid="goal-share-dept-select"
                  onChange={(e) => setSelectedId(e.target.value)}
                >
                  <option value="">{t("decisions.goals.shareSelectDepartment")}</option>
                  {catalog.departments.map((d) => (
                    <option key={d.id} value={d.id}>{d.displayPath || d.name}</option>
                  ))}
                </SelectControl>
              )}

              <SelectControl
                className="dg-select"
                value={selectedRole}
                aria-label={t("decisions.goals.roleSelectLabel")}
                data-testid="goal-share-role-select"
                onChange={(e) => setSelectedRole(e.target.value as Role)}
              >
                <option value="viewer">{t("decisions.goals.shareRoleViewer")}</option>
                <option value="commenter">{t("decisions.goals.shareRoleCommenter")}</option>
                <option value="editor">{t("decisions.goals.shareRoleEditor")}</option>
              </SelectControl>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button type="submit" className="dc-primary dg-btn dg-btn-sm" disabled={busy || !selectedId.trim()} data-testid="goal-share-add-btn">
                <UserPlus size={14} aria-hidden />
                <span>{t("decisions.goals.addParticipantSubmit")}</span>
              </button>
            </div>
          </form>
        )}

        <div className="dg-list">
          {goal.participants.map((p) => (
            <div key={p.userId} className="dg-person-row">
              <div className="dg-person-meta">
                <PersonChip id={p.userId} name={p.name} size={22} />
                <span className="dg-badge dg-badge-neutral">{t(`workspace.decisionGoal.role.${p.role}`)}</span>
              </div>
              {isOwner && goal.state === "active" && p.userId !== goal.ownerId && (
                <button
                  type="button"
                  className="dg-btn dg-btn-sm dg-btn-ghost"
                  disabled={busy}
                  onClick={() => void onRevokeShare({ kind: "user", id: p.userId })}
                >
                  {t("decisions.goals.removeParticipant")}
                </button>
              )}
            </div>
          ))}

          {groupAndDeptShares.length > 0 && (
            <>
              <div className="dg-item-meta" style={{ fontWeight: 600, marginTop: "4px" }}>
                {t("decisions.goals.shareGroupsHeading")}
              </div>
              {groupAndDeptShares.map((g, idx) => {
                const display =
                  g.subject.kind === "group"
                    ? groupNameById.get(g.subject.id) ?? g.label ?? g.subject.id
                    : g.subject.kind === DEPARTMENT_SUBJECT_KIND
                      ? deptNameById.get(g.subject.id) ?? g.label ?? g.subject.id
                      : g.label ?? g.subject.kind;
                return (
                  <div key={`${g.subject.kind}-${idx}`} className="dg-person-row" data-testid={`goal-share-grant-${g.subject.kind}`}>
                    <div className="dg-person-meta">
                      {g.subject.kind === DEPARTMENT_SUBJECT_KIND ? <Building size={16} aria-hidden /> : <Users size={16} aria-hidden />}
                      <strong style={{ fontSize: "13px" }}>{display}</strong>
                      <span className="dg-badge dg-badge-primary">{coreRoleLabel(g.role)}</span>
                    </div>
                    {isOwner && goal.state === "active" && (
                      <button
                        type="button"
                        className="dg-btn dg-btn-sm dg-btn-ghost"
                        disabled={busy}
                        onClick={() => void onRevokeShare(g.subject as Subject)}
                      >
                        {t("decisions.goals.removeParticipant")}
                      </button>
                    )}
                  </div>
                );
              })}
            </>
          )}
        </div>

        <div className="dg-modal-footer">
          <button type="button" className="dg-btn dg-btn-sm dg-btn-ghost" onClick={onCopyLink} data-testid="goal-share-copy-link">
            <Copy size={14} aria-hidden />
            <span>{t("decisions.goals.shareCopyLink")}</span>
          </button>
          <button type="button" className="dc-primary dg-btn dg-btn-sm" onClick={onClose}>
            {t("decisions.goals.done")}
          </button>
        </div>
      </div>
    </div>
  );
}

function StartOaApprovalModal({
  goal,
  busy,
  onStart,
  onClose,
}: {
  goal: DecisionGoalRecord;
  busy: boolean;
  onStart: (input: { templateId: string; title: string; formValues: Record<string, unknown> }) => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const [templates, setTemplates] = useState<ApprovalTemplateSummary[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [title, setTitle] = useState(`${goal.title}`);
  const [notes, setNotes] = useState(goal.summary ?? "");

  useEffect(() => {
    void callCapability<{ templates?: ApprovalTemplateSummary[] } | ApprovalTemplateSummary[]>(
      "approvals.template.list",
      { status: "published" },
    )
      .then((res) => {
        const list = Array.isArray(res) ? res : (res?.templates ?? []);
        setTemplates(list);
        if (list[0]) setTemplateId(list[0].id);
      })
      .catch(() => setTemplates([]));
  }, []);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (!templateId) return;
    const chosen = templates.find((tpl) => tpl.id === templateId);
    const formValues: Record<string, unknown> = {};
    for (const f of chosen?.formSchema?.fields ?? []) {
      if (f.type === "number" || f.type === "currency") formValues[f.id] = 0;
      else if (f.type === "boolean" || f.type === "checkbox") formValues[f.id] = true;
      else if (f.required) formValues[f.id] = notes.trim() || title.trim() || goal.title;
    }
    if (notes.trim() && !formValues.reason && !formValues.notes && !formValues.summary) {
      formValues.summary = notes.trim();
    }
    await onStart({ templateId, title: title.trim() || goal.title, formValues });
  }

  return (
    <div className="dg-modal-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dg-modal" role="dialog" aria-modal="true" aria-label={t("decisions.goals.startApprovalHeading")} data-testid="goal-start-approval-modal">
        <div className="dg-modal-head">
          <h2 className="dg-card-heading">
            <CircleCheckBig size={18} aria-hidden />
            <span>{t("decisions.goals.startApprovalHeading")}</span>
          </h2>
          <button type="button" className="dg-btn dg-btn-sm dg-btn-ghost" onClick={onClose} aria-label={t("decisions.goals.cancel")}>
            <X size={16} aria-hidden />
          </button>
        </div>
        <p className="dg-item-meta">{t("decisions.goals.startApprovalLead")}</p>

        {templates.length === 0 ? (
          <p className="dg-item-meta">{t("decisions.goals.startApprovalNoTemplates")}</p>
        ) : (
          <form className="dc-form" onSubmit={(e) => void handleSubmit(e)}>
            <label className="dc-field">
              <span>{t("decisions.goals.startApprovalTemplateLabel")}</span>
              <SelectControl
                className="dg-select"
                value={templateId}
                data-testid="goal-approval-template-select"
                onChange={(e) => setTemplateId(e.target.value)}
              >
                <option value="">{t("decisions.goals.startApprovalTemplateSelect")}</option>
                {templates.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>{tpl.name}</option>
                ))}
              </SelectControl>
            </label>
            <label className="dc-field">
              <span>{t("decisions.goals.startApprovalTitleLabel")}</span>
              <input
                type="text"
                className="dg-input"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
            </label>
            <label className="dc-field">
              <span>{t("decisions.goals.startApprovalNotesLabel")}</span>
              <textarea
                rows={3}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            </label>
            <div className="dg-modal-footer">
              <button type="button" className="dg-btn dg-btn-sm dg-btn-ghost" onClick={onClose}>
                {t("decisions.goals.cancel")}
              </button>
              <button type="submit" className="dc-primary dg-btn dg-btn-sm" disabled={busy || !templateId} data-testid="goal-approval-submit-btn">
                {t("decisions.goals.startApprovalSubmit")}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}

interface DisplayFinding {
  id: string;
  ids: string[];
  kind: GoalAdvisorFinding["kind"];
  severity: GoalAdvisorFinding["severity"];
  status: GoalAdvisorFinding["status"];
  sourcePath: GoalAdvisorFinding["sourcePath"];
  title: string;
  summary: string;
  anchors: GoalAdvisorFinding["anchors"];
}

function initialOf(name: string | undefined, fallback: string): string {
  const clean = (name || fallback).trim();
  return clean ? clean.slice(0, 1).toUpperCase() : "?";
}

function buildDisplayFindings(findings: GoalAdvisorFinding[]): {
  focus: DisplayFinding[];
  other: DisplayFinding[];
} {
  const openWatchTriggers = findings.filter((f) => f.status === "open" && f.kind === "watch_triggered");
  const focus: DisplayFinding[] = [];
  const other: DisplayFinding[] = [];

  if (openWatchTriggers.length > 0) {
    const primary = openWatchTriggers[0]!;
    const mergedDetails = [...new Set(openWatchTriggers.map((f) => f.summary.trim()).filter(Boolean))].join(" · ");
    const mergedAnchors = openWatchTriggers.flatMap((f) => f.anchors).slice(0, 4);
    focus.push({
      id: primary.id,
      ids: openWatchTriggers.map((f) => f.id),
      kind: "watch_triggered",
      severity: "high",
      status: "open",
      sourcePath: primary.sourcePath,
      title: primary.title,
      summary: mergedDetails || primary.summary,
      anchors: mergedAnchors,
    });
  }

  for (const f of findings) {
    if (f.status === "open" && f.kind === "watch_triggered") continue;
    const item: DisplayFinding = {
      id: f.id,
      ids: [f.id],
      kind: f.kind,
      severity: f.severity,
      status: f.status,
      sourcePath: f.sourcePath,
      title: f.title,
      summary: f.summary,
      anchors: f.anchors,
    };
    const isFocus = f.status === "open" && (f.severity === "high" || f.severity === "warning" || f.sourcePath === "model");
    if (isFocus) focus.push(item);
    else other.push(item);
  }
  return { focus, other };
}

function GenerateBriefingModal({
  busy,
  audience,
  prompt,
  onAudienceChange,
  onPromptChange,
  onGenerate,
  onClose,
}: {
  busy: string;
  audience: string;
  prompt: string;
  onAudienceChange: (value: string) => void;
  onPromptChange: (value: string) => void;
  onGenerate: (format: GoalReportFormat) => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <div className="dg-modal-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dg-modal" role="dialog" aria-modal="true" aria-label={t("decisions.goals.reportsHeading")} data-testid="goal-report-modal">
        <div className="dg-modal-head">
          <h2 className="dg-card-heading">
            <AppWindow size={18} aria-hidden />
            <span>{t("decisions.goals.reportsHeading")}</span>
          </h2>
          <button type="button" className="dg-btn dg-btn-sm dg-btn-ghost" onClick={onClose} aria-label={t("decisions.goals.cancel")}>
            <X size={16} aria-hidden />
          </button>
        </div>
        <p className="dg-item-meta">{t("decisions.goals.reportsLead")}</p>

        <div className="dc-form">
          <label className="dc-field">
            <span>{t("decisions.goals.reportAudienceLabel")}</span>
            <input
              type="text"
              className="dg-input"
              value={audience}
              placeholder={t("decisions.goals.reportAudiencePlaceholder")}
              data-testid="goal-report-audience-input"
              onChange={(e) => onAudienceChange(e.target.value)}
            />
          </label>
          <label className="dc-field">
            <span>{t("decisions.goals.reportPromptLabel")}</span>
            <input
              type="text"
              className="dg-input"
              value={prompt}
              placeholder={t("decisions.goals.reportPromptPlaceholder")}
              data-testid="goal-report-prompt-input"
              onChange={(e) => onPromptChange(e.target.value)}
            />
          </label>
        </div>

        <div className="dg-report-actions">
          <button
            type="button"
            className="dc-primary dg-btn"
            disabled={busy !== ""}
            data-testid="goal-generate-site-btn"
            onClick={() => void onGenerate("site")}
          >
            <AppWindow size={16} aria-hidden />
            <span>{busy === "report-site" ? t("decisions.goals.generating") : t("decisions.goals.generateSite")}</span>
          </button>
          <button
            type="button"
            className="dg-btn dg-btn-ghost"
            disabled={busy !== ""}
            data-testid="goal-generate-smartdoc-btn"
            onClick={() => void onGenerate("smartdoc")}
          >
            <FileText size={16} aria-hidden />
            <span>{busy === "report-smartdoc" ? t("decisions.goals.generating") : t("decisions.goals.generateSmartDoc")}</span>
          </button>
          <button
            type="button"
            className="dg-btn dg-btn-ghost"
            disabled={busy !== ""}
            data-testid="goal-generate-slide-btn"
            onClick={() => void onGenerate("slide")}
          >
            <Slideshow size={16} aria-hidden />
            <span>{busy === "report-slide" ? t("decisions.goals.generating") : t("decisions.goals.generateSlide")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

export function GoalsListView({
  locale,
  workspaceId,
  currentUserId,
}: {
  locale: string;
  workspaceId: string;
  currentUserId?: string;
}) {
  const t = useT();
  const identity = useDecisionIdentity();
  const [goals, setGoals] = useState<DecisionGoalRecord[]>([]);
  const [teamMembers, setTeamMembers] = useState<TeamMemberSummary[]>([]);
  const [scope, setScope] = useState<DecisionGoalListScope>("all");
  const [stateFilter, setStateFilter] = useState<"active" | "archived" | "all">("active");
  const [selectedMemberId, setSelectedMemberId] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [createOpen, setCreateOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await goalApi.listGoals({
        ...(stateFilter === "all" ? {} : { state: stateFilter }),
        scope,
        ...(selectedMemberId ? { memberId: selectedMemberId } : {}),
      });
      setGoals(res.goals);
      if (res.teamMembers) setTeamMembers(res.teamMembers);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [stateFilter, scope, selectedMemberId]);

  useEffect(() => { void load(); }, [load]);

  const availableScopes: DecisionGoalListScope[] = teamMembers.length > 0
    ? ["all", "mine", "shared", "team"]
    : ["all", "mine", "shared"];

  return (
    <section className="dg-page" data-testid="decision-goals-list-section" aria-labelledby="dc-goals-heading">
      <div className="dg-hero">
        <div className="dg-hero-main">
          <div className="dc-chip-row">
            <span className="dg-badge dg-badge-primary">
              <Target size={14} aria-hidden />
              <span>{t("decisions.goals.heading")}</span>
            </span>
          </div>
          <h1 id="dc-goals-heading" className="dg-hero-title">{t("decisions.goals.heading")}</h1>
          <p className="dg-hero-summary">{t("decisions.goals.subtitle")}</p>
        </div>
        <div className="dg-hero-actions">
          {identity.canInitiateGoal && (
            <button
              type="button"
              className="dc-primary dg-btn"
              data-testid="set-decision-goal-btn"
              onClick={() => setCreateOpen(true)}
            >
              <Flag size={16} aria-hidden />
              <span>{t("decisions.goals.setGoalButton")}</span>
            </button>
          )}
        </div>
      </div>

      {createOpen && (
        <CreateGoalModal
          workspaceId={workspaceId}
          onClose={() => setCreateOpen(false)}
          onCreated={(created) => {
            setCreateOpen(false);
            void identity.refresh();
            location.hash = `#/decisions/goals/${encodeURIComponent(created.id)}`;
          }}
        />
      )}

      <div className="dg-toolbar">
        <div className="dg-segmented" role="tablist" aria-label={t("decisions.goals.heading")}>
          {availableScopes.map((s) => (
            <button
              key={s}
              type="button"
              role="tab"
              aria-selected={scope === s}
              className={scope === s ? "dg-seg-active" : undefined}
              data-testid={`goals-scope-${s}`}
              onClick={() => setScope(s)}
            >
              {t(`decisions.goals.scope.${s}`)}
            </button>
          ))}
        </div>

        <div className="dg-toolbar-right">
          {teamMembers.length > 0 && (
            <SelectControl
              className="dg-select"
              style={{ width: "auto", minWidth: "180px", height: "34px" }}
              value={selectedMemberId}
              aria-label={t("decisions.goals.teamMemberFilterLabel")}
              data-testid="goals-team-member-select"
              onChange={(e) => setSelectedMemberId(e.target.value)}
            >
              <option value="">{t("decisions.goals.teamMemberAll")}</option>
              {teamMembers.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}{m.title ? ` · ${m.title}` : ""}
                </option>
              ))}
            </SelectControl>
          )}
          <div className="dg-segmented">
            {(["active", "archived", "all"] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                className={stateFilter === tab ? "dg-seg-active" : undefined}
                data-testid={`goals-filter-${tab}`}
                onClick={() => setStateFilter(tab)}
              >
                {t(`decisions.goals.filter.${tab}`)}
              </button>
            ))}
          </div>
        </div>
      </div>

      {error && <p className="dc-error" role="alert">{error}</p>}
      {loading ? (
        <p className="dc-muted" role="status">{t("decisions.goals.loading")}</p>
      ) : goals.length === 0 ? (
        <p className="dc-empty" data-testid="goals-empty">{t("decisions.goals.empty")}</p>
      ) : (
        <div className="dg-goals-grid">
          {goals.map((g) => {
            const myPart = currentUserId ? g.participants.find((p) => p.userId === currentUserId) : undefined;
            const owner = g.participants.find((p) => p.userId === g.ownerId);
            const isTeamViewOnly = Boolean(currentUserId && !myPart && g.ownerId !== currentUserId);
            const isShared = Boolean(currentUserId && myPart && g.ownerId !== currentUserId);
            return (
              <article key={g.id} className="dg-goal-card" data-testid={`goal-card-${g.id}`}>
                <div className="dg-item-top">
                  <a className="dg-item-title" style={{ fontSize: "16px" }} href={`#/decisions/goals/${encodeURIComponent(g.id)}`}>
                    {g.title}
                  </a>
                  <span className={goalStateBadgeClass(g.state)}>{t(`decisions.goals.state.${g.state}`)}</span>
                </div>
                {g.summary && <p className="dg-finding-body">{g.summary}</p>}
                <div className="dc-chip-row">
                  {myPart && (
                    <span className="dg-badge dg-badge-neutral">{t(`workspace.decisionGoal.role.${myPart.role}`)}</span>
                  )}
                  {isShared && <span className="dg-badge dg-badge-primary">{t("decisions.goals.sharedBadge")}</span>}
                  {isTeamViewOnly && <span className="dg-badge dg-badge-primary">{t("decisions.goals.teamBadge")}</span>}
                  {g.openFindingsCount > 0 && (
                    <span className="dg-badge dg-badge-danger">
                      {t("decisions.goals.openFindingsBadge", { count: g.openFindingsCount })}
                    </span>
                  )}
                  <span className="dg-badge dg-badge-neutral">
                    {t("decisions.goals.decisionsCount", { count: g.decisionIds.length })}
                  </span>
                </div>
                <div className="dg-goal-card-footer">
                  <span>{owner ? t("decisions.goals.ownerBy", { name: owner.name || owner.userId }) : t("decisions.goals.participantsCount", { count: g.participants.length })}</span>
                  <span>
                    {t("decisions.goals.participantsCount", { count: g.participants.length })}
                    {g.reportsCount > 0 ? ` · ${t("decisions.goals.reportsCount", { count: g.reportsCount })}` : ""}
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function GoalDashboard({
  goalId,
  workspaceId,
  currentUserId,
  locale,
  onBack,
}: {
  goalId: string;
  workspaceId: string;
  currentUserId?: string;
  locale: string;
  onBack: () => void;
}) {
  const t = useT();
  const identity = useDecisionIdentity();
  const [goal, setGoal] = useState<DecisionGoalRecord>();
  const [linkedDecisions, setLinkedDecisions] = useState<DecisionRecord[]>([]);
  const [oaApprovals, setOaApprovals] = useState<LiveOaApproval[]>([]);
  const [findings, setFindings] = useState<GoalAdvisorFinding[]>([]);
  const [watches, setWatches] = useState<GoalWatch[]>([]);
  const [reports, setReports] = useState<GoalReportArtifact[]>([]);
  const [shares, setShares] = useState<GoalShareGrantView[]>([]);
  const [driveFiles, setDriveFiles] = useState<DriveFileSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  // Modals & collapsible disclosures
  const [shareOpen, setShareOpen] = useState(false);
  const [approvalModalOpen, setApprovalModalOpen] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [otherFindingsOpen, setOtherFindingsOpen] = useState(false);
  const [bindFormOpen, setBindFormOpen] = useState(false);
  const [watchFormOpen, setWatchFormOpen] = useState(false);

  // Inline forms
  const [bindType, setBindType] = useState<string>(FILE_RESOURCE);
  const [bindId, setBindId] = useState("");
  const [bindRole, setBindRole] = useState<GoalBindingRole>("primary_artifact");
  const [bindTitle, setBindTitle] = useState("");
  const [watchSummary, setWatchSummary] = useState("");
  const [watchDue, setWatchDue] = useState("");
  const [reportPrompt, setReportPrompt] = useState("");
  const [reportAudience, setReportAudience] = useState("");

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [g, fRes, wRes, rRes, sRes] = await Promise.all([
        goalApi.getGoal(goalId),
        goalApi.listFindings(goalId),
        goalApi.listWatches(goalId),
        goalApi.listReports(goalId).catch(() => ({ reports: [] as GoalReportArtifact[] })),
        goalApi.listShares(goalId).catch(() => ({ ownerId: "", grants: [] as GoalShareGrantView[] })),
      ]);
      setGoal(g);
      setFindings(fRes.findings);
      setWatches(wRes.watches);
      setReports(rRes.reports);
      setShares(sRes.grants);

      const approvalBindings = g.bindings.filter((b) => b.resource.type === APPROVAL_REQUEST_TYPE);
      const [decs, approvalsResolved] = await Promise.all([
        Promise.all(g.decisionIds.map((dId) => decisionsApi.get(dId).catch(() => undefined))),
        Promise.all(
          approvalBindings.map(async (b): Promise<LiveOaApproval> => {
            try {
              const req = await callCapability<{ id?: string; title?: string; status?: string; updatedAt?: string | number }>(
                "approvals.request.get",
                { id: b.resource.id },
              );
              return {
                id: b.resource.id,
                title: req?.title || b.title || b.resource.id,
                status: req?.status || "pending",
                href: `#/approvals/${encodeURIComponent(b.resource.id)}`,
                updatedAt: req?.updatedAt,
              };
            } catch {
              return {
                id: b.resource.id,
                title: b.title || b.resource.id,
                status: "restricted",
                href: `#/approvals/${encodeURIComponent(b.resource.id)}`,
              };
            }
          }),
        ),
      ]);
      setLinkedDecisions(decs.filter((d): d is DecisionRecord => Boolean(d)));
      setOaApprovals(approvalsResolved);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [goalId]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  useEffect(() => {
    if (!bindFormOpen || bindType !== FILE_RESOURCE || driveFiles.length > 0) return;
    void callCapability<{ files?: DriveFileSummary[] } | DriveFileSummary[]>("drive.file.list", { limit: 40 })
      .then((res) => {
        const list = Array.isArray(res) ? res : (res?.files ?? []);
        setDriveFiles(list.filter((f) => Boolean(f.id && f.name)));
      })
      .catch(() => undefined);
  }, [bindFormOpen, bindType, driveFiles.length]);

  const myParticipant = goal?.participants.find((p) => p.userId === currentUserId);
  const isOwner = myParticipant?.role === "owner" || goal?.ownerId === currentUserId;
  const canCollect = isOwner || myParticipant?.role === "decider" || myParticipant?.role === "contributor";
  const canDecide = isOwner || myParticipant?.role === "decider";
  const isManagerViewOnly = Boolean(goal && currentUserId && !myParticipant && goal.ownerId !== currentUserId);

  async function runBusy(key: string, work: () => Promise<void>, successMessage?: string) {
    setBusy(key);
    setError("");
    setNotice("");
    try {
      await work();
      if (successMessage) setNotice(successMessage);
      await loadAll();
      await identity.refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy("");
    }
  }

  async function handleGenerateReport(format: GoalReportFormat) {
    if (!goal) return;
    await runBusy(
      `report-${format}`,
      async () => {
        const companionIds = format === "site"
          ? reports.filter((r) => r.format !== "site").map((r) => r.id)
          : [];
        await goalApi.generateReport({
          goalId: goal.id,
          format,
          ...(reportAudience.trim() ? { audience: reportAudience.trim() } : {}),
          ...(reportPrompt.trim() ? { prompt: reportPrompt.trim() } : {}),
          ...(companionIds.length ? { companionReportIds: companionIds } : {}),
        });
        setReportModalOpen(false);
      },
      t("decisions.goals.reportGeneratedNotice"),
    );
  }

  function handleCopyGoalLink() {
    if (!goal) return;
    const url = `${location.origin}${location.pathname}#/decisions/goals/${encodeURIComponent(goal.id)}`;
    void navigator.clipboard?.writeText(url).catch(() => undefined);
    setNotice(t("decisions.goals.shareLinkCopied"));
  }

  if (loading) return <p className="dc-muted" role="status">{t("decisions.goals.loading")}</p>;
  if (!goal) return <p className="dc-error" role="alert">{error || t("decisions.goals.notFound")}</p>;

  const fileAndCollabBindings = goal.bindings.filter((b) => b.resource.type !== APPROVAL_REQUEST_TYPE);
  const { focus: focusFindings, other: otherFindings } = buildDisplayFindings(findings);
  const standaloneWatches = watches.filter(
    (w) => !fileAndCollabBindings.some((b) => watchMatchesBinding(w, b)),
  );
  const sharedGroupsAndDepts = shares.filter((s) => s.subject.kind !== "user");
  const visibleAvatars = goal.participants.slice(0, 3);
  const extraCollaborators = Math.max(0, goal.participants.length - visibleAvatars.length) + sharedGroupsAndDepts.length;

  const renderFindingCard = (f: DisplayFinding) => (
    <article key={f.id} className={`dg-finding dg-finding-${f.severity}`} data-testid={`goal-finding-${f.kind}`}>
      <div className="dg-finding-head">
        <div className="dg-finding-title-wrap">
          <h3 className="dg-finding-title">{f.title}</h3>
          <div className="dc-chip-row">
            <span className={severityBadgeClass(f.severity)}>
              {f.severity === "high" && <TriangleAlert size={12} aria-hidden />}
              <span>{t(`decisions.goals.severity.${f.severity}`)}</span>
            </span>
            {f.sourcePath === "model" && (
              <span className="dg-badge dg-badge-ai" data-testid="goal-finding-source-ai">
                {t("decisions.goals.sourceAi")}
              </span>
            )}
            <span className="dg-badge dg-badge-neutral">{t(`decisions.goals.findingKind.${f.kind}`)}</span>
            {f.status !== "open" && (
              <span className={f.status === "resolved" ? "dg-badge dg-badge-ok" : "dg-badge dg-badge-neutral"}>
                {t(`decisions.goals.findingStatus.${f.status}`)}
              </span>
            )}
          </div>
        </div>
        {canCollect && f.status === "open" && (
          <div className="dg-finding-actions">
            <button
              type="button"
              className="dg-btn dg-btn-sm dg-btn-ghost"
              disabled={busy !== ""}
              onClick={() => void runBusy(`find-${f.id}`, async () => {
                for (const fid of f.ids) await goalApi.updateFindingStatus(goal.id, fid, "acknowledged");
              })}
            >
              {t("decisions.goals.acknowledge")}
            </button>
            <button
              type="button"
              className="dg-btn dg-btn-sm dg-btn-ghost"
              disabled={busy !== ""}
              onClick={() => void runBusy(`find-${f.id}`, async () => {
                for (const fid of f.ids) await goalApi.updateFindingStatus(goal.id, fid, "resolved");
              })}
            >
              {t("decisions.goals.resolve")}
            </button>
          </div>
        )}
      </div>
      <p className="dg-finding-body">{f.summary}</p>
      {f.anchors.length > 0 && (
        <div className="dc-chip-row">
          {f.anchors.map((a, idx) => {
            const href = passageAnchorHref(a.resource, a.anchor, a.revision ? { revision: a.revision } : undefined);
            return href ? (
              <a key={idx} href={href} className="dg-source-chip">
                <LinkIcon size={12} aria-hidden />
                <span>{t("decisions.goals.openSourceLink")} #{idx + 1}</span>
              </a>
            ) : null;
          })}
        </div>
      )}
    </article>
  );

  return (
    <section className="dg-dashboard" data-testid="goal-dashboard" aria-labelledby="goal-dash-title">
      {/* Compact Executive Header — zero duplicate KPI tiles */}
      <header className="dg-hero">
        <div className="dg-hero-main">
          <button type="button" className="dg-back-link" onClick={onBack}>
            <ArrowLeft size={15} aria-hidden />
            <span>{t("decisions.goals.backToGoals")}</span>
          </button>
          <div className="dg-hero-title-row">
            <h1 id="goal-dash-title" className="dg-hero-title" data-testid="goal-dashboard-title">{goal.title}</h1>
            <span className={goalStateBadgeClass(goal.state)} data-testid="goal-dashboard-state">
              {t(`decisions.goals.state.${goal.state}`)}
            </span>
            {myParticipant && (
              <span className="dg-badge dg-badge-neutral" data-testid="goal-dashboard-my-role">
                {t(`workspace.decisionGoal.role.${myParticipant.role}`)}
              </span>
            )}
            {isManagerViewOnly && (
              <span className="dg-badge dg-badge-primary" data-testid="goal-dashboard-manager-view">
                {t("decisions.goals.viewingAsManager")}
              </span>
            )}
            {goal.deadlineAt && (
              <span className="dg-badge dg-badge-neutral">
                <Clock3 size={13} aria-hidden />
                <span>{t("decisions.goals.deadlineDue", { when: formatWhen(goal.deadlineAt, locale) })}</span>
              </span>
            )}
          </div>
          {goal.summary && <p className="dg-hero-summary">{goal.summary}</p>}
        </div>

        <div className="dg-hero-actions">
          <button
            type="button"
            className="dg-share-pill"
            data-testid={isOwner ? "goal-share-btn" : "goal-participants-btn"}
            onClick={() => setShareOpen(true)}
            title={t("decisions.goals.participantsHeading")}
          >
            <span className="dg-avatar-stack" aria-hidden>
              {visibleAvatars.map((p) => (
                <span key={p.userId} className="dg-avatar-dot">{initialOf(p.name, p.userId)}</span>
              ))}
              {extraCollaborators > 0 && (
                <span className="dg-avatar-dot dg-avatar-more">+{extraCollaborators}</span>
              )}
            </span>
            <Share2 size={14} aria-hidden />
            <span>{isOwner ? t("decisions.goals.shareButton") : t("decisions.goals.accessButton")}</span>
          </button>

          {canCollect && (
            <button
              type="button"
              className="dc-primary dg-btn"
              disabled={busy !== ""}
              data-testid="goal-open-report-modal-btn"
              onClick={() => setReportModalOpen(true)}
            >
              <AppWindow size={16} aria-hidden />
              <span>{t("decisions.goals.generateReportCta")}</span>
            </button>
          )}
          {canDecide && goal.state === "active" && (
            <button
              type="button"
              className="dg-btn dg-btn-ghost"
              disabled={busy !== ""}
              data-testid="goal-archive-btn"
              onClick={() => void runBusy("archive", async () => { await goalApi.archiveGoal(goal.id); }, t("decisions.goals.archivedNotice"))}
            >
              <Check size={16} aria-hidden />
              <span>{t("decisions.goals.archiveButton")}</span>
            </button>
          )}
          {isOwner && goal.state !== "active" && (
            <button
              type="button"
              className="dg-btn dg-btn-ghost"
              disabled={busy !== ""}
              data-testid="goal-reopen-btn"
              onClick={() => void runBusy("reopen", async () => { await goalApi.reopenGoal(goal.id); }, t("decisions.goals.reopenedNotice"))}
            >
              <RotateCw size={16} aria-hidden />
              <span>{t("decisions.goals.reopenButton")}</span>
            </button>
          )}
          {!isOwner && !canCollect && (
            <button
              type="button"
              className="dg-btn dg-btn-ghost"
              data-testid="goal-copy-link-btn"
              onClick={() => void handleCopyGoalLink()}
            >
              <Copy size={15} aria-hidden />
              <span>{t("decisions.goals.shareCopyLink")}</span>
            </button>
          )}
        </div>
      </header>

      {notice && <p className="dc-status" role="status" data-testid="goal-dashboard-notice" style={{ margin: 0 }}>{notice}</p>}
      {error && <p className="dc-error" role="alert" data-testid="goal-dashboard-error" style={{ margin: 0 }}>{error}</p>}

      {/* Single-Screen 2-Column, 3-Block Executive Workspace */}
      <div className="dg-grid">
        {/* LEFT MAIN COLUMN: ① Advisor Focus  ② Decision & Approval Chain */}
        <div className="dg-col">
          {/* Block 1: Advisor Focus (high-signal open risks & AI Advisor upfront; quiet/resolved folded) */}
          <section className="dg-card" data-testid="goal-advisor-section">
            <div className="dg-card-head">
              <div>
                <h2 className="dg-card-heading">
                  <FactCheck size={18} aria-hidden />
                  <span>{t("decisions.goals.advisorFocusHeading")}</span>
                </h2>
              </div>
              <div className="dc-chip-row">
                {focusFindings.length > 0 && (
                  <span className="dg-badge dg-badge-danger">
                    {t("decisions.goals.focusCountBadge", { count: focusFindings.length })}
                  </span>
                )}
                {canCollect && goal.state === "active" && (
                  <button
                    type="button"
                    className="dg-btn dg-btn-sm dg-btn-ghost"
                    disabled={busy !== ""}
                    data-testid="goal-run-advisor-btn"
                    onClick={() => void runBusy("advisor", async () => { await goalApi.runAdvisor(goal.id); }, t("decisions.goals.advisorCompleted"))}
                  >
                    <RotateCw size={13} aria-hidden />
                    <span>{t("decisions.goals.runAdvisorShort")}</span>
                  </button>
                )}
              </div>
            </div>

            {focusFindings.length === 0 && otherFindings.length === 0 ? (
              <p className="dg-item-meta">{t("decisions.goals.advisorEmpty")}</p>
            ) : (
              <>
                {focusFindings.length === 0 ? (
                  <p className="dg-item-meta">{t("decisions.goals.advisorAllClear")}</p>
                ) : (
                  <div className="dg-list">
                    {focusFindings.map(renderFindingCard)}
                  </div>
                )}

                {otherFindings.length > 0 && (
                  <div className="dg-disclosure-wrap">
                    <button
                      type="button"
                      className="dg-disclosure-btn"
                      aria-expanded={otherFindingsOpen}
                      data-testid="goal-advisor-other-toggle"
                      onClick={() => setOtherFindingsOpen((v) => !v)}
                    >
                      {otherFindingsOpen ? <ChevronDown size={15} aria-hidden /> : <ChevronRight size={15} aria-hidden />}
                      <span>{t("decisions.goals.advisorOtherToggle", { count: otherFindings.length })}</span>
                    </button>
                    {otherFindingsOpen && (
                      <div className="dg-list" style={{ marginTop: "10px" }}>
                        {otherFindings.map(renderFindingCard)}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </section>

          {/* Block 2: Decision & Approval Chain (Decisions + Drive Lock Snapshots + OA Approvals) */}
          <section className="dg-card" data-testid="goal-decisions-section">
            <div className="dg-card-head">
              <div>
                <h2 className="dg-card-heading">
                  <ListChecks size={18} aria-hidden />
                  <span>{t("decisions.goals.linkedDecisionsHeading")}</span>
                </h2>
              </div>
              {canCollect && goal.state === "active" && (
                <button
                  type="button"
                  className="dg-btn dg-btn-sm dg-btn-ghost"
                  data-testid="goal-start-approval-btn"
                  onClick={() => setApprovalModalOpen(true)}
                >
                  <CircleCheckBig size={14} aria-hidden />
                  <span>{t("decisions.goals.startApprovalButton")}</span>
                </button>
              )}
            </div>

            {linkedDecisions.length === 0 && oaApprovals.length === 0 ? (
              <p className="dg-item-meta">{t("decisions.goals.noLinkedDecisions")}</p>
            ) : (
              <div className="dg-list">
                {linkedDecisions.map((d) => (
                  <article key={d.id} className="dg-item" data-testid={`goal-linked-decision-${d.id}`}>
                    <div className="dg-item-top">
                      <a className="dg-item-title" href={`#/decisions/${encodeURIComponent(d.id)}`}>
                        {d.question}
                      </a>
                      <span className={decisionStateBadgeClass(d.state)}>{t(`decisions.state.${d.state}`)}</span>
                    </div>
                    {d.choice && (
                      <p className="dg-item-meta">
                        {t("decisions.goals.decidedSummary", {
                          rationale: d.choice.rationale || d.choice.optionId,
                          when: formatWhen(d.choice.decidedAt, locale),
                        })}
                      </p>
                    )}
                    {d.materials.length > 0 && (
                      <div className="dc-chip-row">
                        {d.materials.map((m) => {
                          const href = m.pinned
                            ? passageAnchorHref(m.pinned.resource, m.pinned.anchor, m.pinned.revision ? { revision: m.pinned.revision } : undefined)
                            : m.externalRecord?.href;
                          return href ? (
                            <a key={m.id} href={href} className="dg-source-chip" data-testid={`goal-material-link-${m.id}`}>
                              <LinkIcon size={12} aria-hidden />
                              <span>{m.title}</span>
                            </a>
                          ) : (
                            <span key={m.id} className="dg-badge dg-badge-neutral">{m.title}</span>
                          );
                        })}
                      </div>
                    )}
                  </article>
                ))}

                {oaApprovals.map((apr) => (
                  <article key={apr.id} className="dg-item" data-testid={`goal-oa-approval-${apr.id}`}>
                    <div className="dg-item-top">
                      <div className="dc-chip-row" style={{ minWidth: 0 }}>
                        <span className="dg-badge dg-badge-primary">{t("decisions.goals.oaApprovalTag")}</span>
                        <a className="dg-item-title" href={apr.href}>{apr.title}</a>
                      </div>
                      <span className={oaApprovalBadgeClass(apr.status)}>
                        {t(`decisions.goals.oaApprovalStatus.${apr.status}`)}
                      </span>
                    </div>
                    {apr.updatedAt && (
                      <p className="dg-item-meta">{formatWhen(apr.updatedAt, locale)}</p>
                    )}
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>

        {/* RIGHT RAIL: ③ Unified Core Files & Briefings */}
        <aside className="dg-col">
          <section className="dg-card" data-testid="goal-materials-section">
            <div className="dg-card-head">
              <div>
                <h2 className="dg-card-heading">
                  <Radar size={18} aria-hidden />
                  <span>{t("decisions.goals.materialsAndBriefingsHeading")}</span>
                </h2>
              </div>
            </div>

            {/* Section A: Linked Files & Integrity Watch */}
            <div data-testid="goal-bindings-section" className="dg-subblock">
              <div className="dg-subhead">
                <span className="dg-subhead-label">{t("decisions.goals.bindingsHeading")}</span>
                {canCollect && (
                  <div className="dc-chip-row">
                    {goal.state === "active" && (
                      <button
                        type="button"
                        className="dg-btn dg-btn-xs dg-btn-ghost"
                        onClick={() => setBindFormOpen((v) => !v)}
                      >
                        <Plus size={13} aria-hidden />
                        <span>{t("decisions.goals.addResourceShort")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="dg-btn dg-btn-xs dg-btn-ghost"
                      disabled={busy !== ""}
                      data-testid="goal-evaluate-watches-btn"
                      onClick={() => void runBusy("eval-watch", async () => { await goalApi.evaluateWatches(goal.id); })}
                    >
                      {t("decisions.goals.evaluateWatches")}
                    </button>
                    <button
                      type="button"
                      className="dg-btn dg-btn-xs dg-btn-ghost"
                      aria-label={t("decisions.goals.addWatchToggle")}
                      title={t("decisions.goals.addWatchToggle")}
                      onClick={() => setWatchFormOpen((v) => !v)}
                    >
                      <Plus size={13} aria-hidden />
                      <span>{t("decisions.goals.addWatchToggle")}</span>
                    </button>
                  </div>
                )}
              </div>

              <div data-testid="goal-watches-section" className="dg-list">
                {fileAndCollabBindings.length === 0 ? (
                  <p className="dg-item-meta">{t("decisions.goals.bindingsEmpty")}</p>
                ) : (
                  fileAndCollabBindings.map((b) => {
                    const href = bindingHref(b);
                    const fileWatches = watches.filter((w) => watchMatchesBinding(w, b));
                    const triggeredWatch = fileWatches.find((w) => w.status === "triggered");
                    const activeWatch = fileWatches.find((w) => w.status === "watching");
                    const primaryWatch = triggeredWatch ?? activeWatch;
                    return (
                      <div
                        key={b.id}
                        className={`dg-item ${triggeredWatch ? "dg-item-triggered" : ""}`}
                        data-testid={`goal-binding-${b.resource.id}`}
                      >
                        <div className="dg-item-top">
                          {href ? (
                            <a href={href} className="dg-item-title" data-testid={`goal-binding-link-${b.resource.id}`}>
                              {b.title || b.resource.id}
                            </a>
                          ) : (
                            <strong className="dg-item-title">{b.title || b.resource.id}</strong>
                          )}
                          {b.pinnedRevision && <span className="dg-badge dg-badge-ok">{b.pinnedRevision}</span>}
                        </div>
                        <div className="dc-chip-row">
                          <span className="dg-badge dg-badge-neutral">{t(`decisions.goals.bindingRole.${b.bindingRole}`)}</span>
                          {primaryWatch && (
                            <span
                              className={watchStatusBadgeClass(primaryWatch.status)}
                              data-testid={`goal-watch-${primaryWatch.status}`}
                            >
                              {t(`decisions.goals.watchStatus.${primaryWatch.status}`)}
                            </span>
                          )}
                          {triggeredWatch?.linkedReviewId && (
                            <span className="dg-badge dg-badge-warn">{t("decisions.goals.reviewBroughtForward")}</span>
                          )}
                        </div>
                        {triggeredWatch?.triggeredAt && (
                          <p className="dg-item-meta">
                            {t("decisions.goals.watchTriggeredAt", { when: formatWhen(triggeredWatch.triggeredAt, locale) })}
                          </p>
                        )}
                      </div>
                    );
                  })
                )}

                {standaloneWatches.map((w) => (
                  <div key={w.id} className={`dg-item ${w.status === "triggered" ? "dg-item-triggered" : ""}`} data-testid={`goal-watch-${w.status}`}>
                    <div className="dg-item-top">
                      <strong className="dg-item-title">{w.conditionSummary}</strong>
                      <span className={watchStatusBadgeClass(w.status)}>{t(`decisions.goals.watchStatus.${w.status}`)}</span>
                    </div>
                    <div className="dc-chip-row">
                      <span className="dg-badge dg-badge-neutral">{t(`decisions.goals.watchKind.${w.kind}`)}</span>
                      {canCollect && w.status === "watching" && (
                        <button
                          type="button"
                          className="dg-btn dg-btn-xs dg-btn-ghost"
                          onClick={() => void runBusy(`dismiss-${w.id}`, async () => { await goalApi.dismissWatch(goal.id, w.id); })}
                        >
                          {t("decisions.goals.dismissWatch")}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {bindFormOpen && canCollect && goal.state === "active" && (
                <form
                  className="dg-inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!bindId.trim()) return;
                    void runBusy("bind", async () => {
                      await goalApi.bindResource({
                        goalId: goal.id,
                        resource: { workspace: workspaceId, type: bindType, id: bindId.trim() },
                        bindingRole: bindRole,
                        ...(bindTitle.trim() ? { title: bindTitle.trim() } : {}),
                      });
                      setBindId("");
                      setBindTitle("");
                      setBindFormOpen(false);
                    });
                  }}
                >
                  <div className="dg-inline-form-row">
                    <SelectControl className="dg-select" value={bindType} onChange={(e) => { setBindType(e.target.value); setBindId(""); }} aria-label={t("decisions.goals.bindTypeLabel")}>
                      <option value={FILE_RESOURCE}>{t("decisions.goals.bindTypeFile")}</option>
                      <option value={["meet", "meeting"].join(".")}>{t("decisions.goals.bindTypeMeeting")}</option>
                      <option value={["chat", "conversation"].join(".")}>{t("decisions.goals.bindTypeChat")}</option>
                    </SelectControl>
                    <SelectControl className="dg-select" value={bindRole} onChange={(e) => setBindRole(e.target.value as GoalBindingRole)} aria-label={t("decisions.goals.bindRoleLabel")}>
                      {GOAL_BINDING_ROLES.filter((r) => r !== "approval").map((r) => (
                        <option key={r} value={r}>{t(`decisions.goals.bindingRole.${r}`)}</option>
                      ))}
                    </SelectControl>
                  </div>
                  {bindType === FILE_RESOURCE && driveFiles.length > 0 ? (
                    <SelectControl
                      className="dg-select"
                      value={bindId}
                      onChange={(e) => {
                        const picked = driveFiles.find((f) => f.id === e.target.value);
                        setBindId(e.target.value);
                        if (picked) setBindTitle(picked.name);
                      }}
                    >
                      <option value="">{t("decisions.goals.bindFileSelect")}</option>
                      {driveFiles.map((f) => (
                        <option key={f.id} value={f.id}>{f.name}</option>
                      ))}
                    </SelectControl>
                  ) : (
                    <input
                      type="text"
                      className="dg-input"
                      value={bindId}
                      placeholder={t("decisions.goals.bindIdPlaceholder")}
                      onChange={(e) => setBindId(e.target.value)}
                    />
                  )}
                  <input
                    type="text"
                    className="dg-input"
                    value={bindTitle}
                    placeholder={t("decisions.goals.bindTitlePlaceholder")}
                    onChange={(e) => setBindTitle(e.target.value)}
                  />
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                    <button type="button" className="dg-btn dg-btn-sm dg-btn-ghost" onClick={() => setBindFormOpen(false)}>
                      {t("decisions.goals.cancel")}
                    </button>
                    <button type="submit" className="dc-primary dg-btn dg-btn-sm" disabled={busy !== "" || !bindId.trim()}>
                      {t("decisions.goals.bindSubmit")}
                    </button>
                  </div>
                </form>
              )}

              {watchFormOpen && canCollect && (
                <form
                  className="dg-inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!watchSummary.trim()) return;
                    void runBusy("add-watch", async () => {
                      await goalApi.createWatch({
                        goalId: goal.id,
                        ...(goal.primaryDecisionId ? { decisionId: goal.primaryDecisionId } : {}),
                        kind: watchDue ? "date" : "file_change",
                        target: watchDue
                          ? { triggerAt: new Date(watchDue).toISOString() }
                          : fileAndCollabBindings[0]
                            ? { resourceType: fileAndCollabBindings[0].resource.type, resourceId: fileAndCollabBindings[0].resource.id }
                            : {},
                        conditionSummary: watchSummary.trim(),
                      });
                      setWatchSummary("");
                      setWatchDue("");
                      setWatchFormOpen(false);
                    });
                  }}
                >
                  <input
                    type="text"
                    className="dg-input"
                    value={watchSummary}
                    placeholder={t("decisions.goals.watchPlaceholder")}
                    onChange={(e) => setWatchSummary(e.target.value)}
                  />
                  <input
                    type="datetime-local"
                    className="dg-input"
                    value={watchDue}
                    aria-label={t("decisions.goals.watchDateLabel")}
                    onChange={(e) => setWatchDue(e.target.value)}
                  />
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                    <button type="button" className="dg-btn dg-btn-sm dg-btn-ghost" onClick={() => setWatchFormOpen(false)}>
                      {t("decisions.goals.cancel")}
                    </button>
                    <button type="submit" className="dc-primary dg-btn dg-btn-sm" disabled={busy !== "" || !watchSummary.trim()}>
                      {t("decisions.goals.addWatchSubmit")}
                    </button>
                  </div>
                </form>
              )}
            </div>

            <hr className="dg-card-divider" />

            {/* Section B: Generated Executive Briefings (form tucked into modal) */}
            <div data-testid="goal-reports-section" className="dg-subblock">
              <div className="dg-subhead">
                <span className="dg-subhead-label">
                  {t("decisions.goals.briefingsRailHeading", { count: reports.length })}
                </span>
                {canCollect && (
                  <button
                    type="button"
                    className="dg-btn dg-btn-xs dg-btn-ghost"
                    onClick={() => setReportModalOpen(true)}
                  >
                    <Plus size={13} aria-hidden />
                    <span>{t("decisions.goals.generateReportShort")}</span>
                  </button>
                )}
              </div>

              {reports.length === 0 ? (
                <p className="dg-item-meta">{t("decisions.goals.reportsEmpty")}</p>
              ) : (
                <div className="dg-list">
                  {reports.map((r) => (
                    <article key={r.id} className="dg-item" data-testid={`goal-report-card-${r.format}`}>
                      <div className="dg-item-top">
                        <div className="dc-chip-row" style={{ minWidth: 0 }}>
                          <ReportFormatIcon format={r.format} />
                          <a href={r.href} className="dg-item-title" data-testid={`goal-report-link-${r.format}`}>
                            {r.title}
                          </a>
                        </div>
                        <span className="dg-badge dg-badge-primary">{t(`decisions.goals.reportFormat.${r.format}`)}</span>
                      </div>
                      <p className="dg-item-meta">
                        {t("decisions.goals.evidenceRefsCount", { count: r.evidenceRefs.length })} · {formatWhen(r.createdAt, locale)}
                      </p>
                    </article>
                  ))}
                </div>
              )}
            </div>
          </section>
        </aside>
      </div>

      {reportModalOpen && canCollect && (
        <GenerateBriefingModal
          busy={busy}
          audience={reportAudience}
          prompt={reportPrompt}
          onAudienceChange={setReportAudience}
          onPromptChange={setReportPrompt}
          onGenerate={handleGenerateReport}
          onClose={() => setReportModalOpen(false)}
        />
      )}

      {shareOpen && (
        <ShareGoalModal
          goal={goal}
          shares={shares}
          isOwner={isOwner}
          busy={busy !== ""}
          onCopyLink={handleCopyGoalLink}
          onClose={() => setShareOpen(false)}
          onGrantShare={async (subject, role) => {
            await runBusy(
              "share-grant",
              async () => { await goalApi.grantShare(goal.id, subject, role); },
              t("decisions.goals.shareUpdatedNotice"),
            );
          }}
          onRevokeShare={async (subject) => {
            await runBusy(
              "share-revoke",
              async () => { await goalApi.revokeShare(goal.id, subject); },
              t("decisions.goals.shareUpdatedNotice"),
            );
          }}
        />
      )}

      {approvalModalOpen && (
        <StartOaApprovalModal
          goal={goal}
          busy={busy !== ""}
          onClose={() => setApprovalModalOpen(false)}
          onStart={async (input) => {
            await runBusy(
              "start-approval",
              async () => {
                await goalApi.startApproval({ goalId: goal.id, ...input });
                setApprovalModalOpen(false);
              },
              t("decisions.goals.startApprovalDone"),
            );
          }}
        />
      )}
    </section>
  );
}
