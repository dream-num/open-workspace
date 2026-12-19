import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { Role, Subject } from "@open-workspace/core/access";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { displayTimeZone } from "@open-workspace/client-core/localization";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { useProjectIdentity } from "@open-workspace/client-core/project-identity";
import { useT } from "@open-workspace/client-core/i18n";
import { reminderInstant, sourceKind } from "./project-sources";
import { displayDate } from "@open-workspace/client-core/model";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import {
  AppWindow,
  ArrowLeft,
  Building,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  Copy,
  FactCheck,
  FileText,
  FolderKanban,
  Link as LinkIcon,
  Plus,
  Radar,
  RefreshCw,
  Share2,
  Slideshow,
  TriangleAlert,
  UserPlus,
  Users,
  X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { passageAnchorHref } from "@open-workspace/core/anchors";
import {
  PROJECT_CAPABILITIES,
  PROJECT_EVENTS,
  PROJECT_RESOURCE_TYPE,
  type ProjectRecord,
  type GoalAdvisorFinding,
  type GoalBinding,
  type GoalReportArtifact,
  type GoalReportFormat,
  type GoalShareGrantView,
  type GoalWatch,
} from "@open-workspace/core/projects";
import type { DecisionRecord } from "@open-workspace/core/project-records";
import { capability, provideSurface, providerId } from "@open-workspace/client-core/surface";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { recordsApi } from "./api";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { projectApi } from "./project-api";
import { Materials } from "./Materials";
import { ProjectForm } from "./ProjectForm";
import { Popover } from "@open-workspace/client-core/ui/Popover";
import { ProjectGraph } from "./ProjectGraph";
import { ProjectOverview } from "./ProjectOverview";
import { ProjectApprovals } from "./ProjectApprovals";
import { ProjectSections } from "./ProjectSections";
import { Stakeholders } from "./Stakeholders";

const mainTabs = ["overview", "communication", "people", "progress", "approvals", "graph"] as const;
const moreTabs = ["related", "reference", "review", "automation"] as const;
const tabs = [...mainTabs, ...moreTabs] as const;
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

function formatWhen(value: string | number | undefined, locale: string): string {
  if (value === undefined || value === "") return "";
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return String(value);
  return displayDate(ms, locale, { dateStyle: "medium", timeStyle: "short" });
}

function severityBadgeClass(severity: GoalAdvisorFinding["severity"]): string {
  if (severity === "high") return "dg-badge dg-badge-danger";
  if (severity === "warning") return "dg-badge dg-badge-warn";
  return "dg-badge dg-badge-neutral";
}

function goalStateBadgeClass(state: ProjectRecord["state"]): string {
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

function GoalDialog({ id, title, icon, onClose, children }: {
  id: string;
  title: string;
  icon: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const heading = id + "-title";
  return (
    <Modal className="dc-modal dg-dialog" labelledBy={heading} onClose={onClose}>
      <div className="dg-modal" data-testid={id}>
        <div className="dg-modal-head">
          <h2 id={heading}>{icon}{title}</h2>
          <button type="button" className="dc-icon-btn" onClick={onClose} aria-label={t("projects.workspace.cancel")}>
            <X size={20} aria-hidden />
          </button>
        </div>
        {children}
      </div>
    </Modal>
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
  goal: ProjectRecord;
  shares: GoalShareGrantView[];
  isOwner: boolean;
  busy: boolean;
  onGrantShare: (subject: Subject, role: Role) => Promise<void>;
  onRevokeShare: (subject: Subject) => Promise<void>;
  onCopyLink: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [tab, setTab] = useState<"user" | "group" | "department" | "members">("user");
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
  const existingUsers = new Set([goal.ownerId]);
  const userCandidates = catalog.people.filter((p) => !existingUsers.has(p.id));

  async function handleGrant(event: FormEvent) {
    event.preventDefault();
    const id = selectedId.trim();
    if (tab === "members") return onGrantShare({ kind: "members" }, "viewer");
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

  const sharedAccess = shares;

  function coreRoleLabel(role: Role): string {
    if (role === "manager") return t("projects.workspace.shareManager");
    if (role === "editor") return t("projects.workspace.shareRoleEditor");
    if (role === "commenter") return t("projects.workspace.shareRoleCommenter");
    return t("projects.workspace.shareRoleViewer");
  }

  return (
    <GoalDialog id="goal-share-modal" title={t("projects.workspace.shareHeading")} icon={<Share2 size={24}/>} onClose={onClose}>
      <p className="dg-item-meta">{t("projects.workspace.shareLead")}</p>

      {isOwner && (
        <form className="dg-inline-form" onSubmit={(e) => void handleGrant(e)}>
          <div className="dg-segmented" style={{ alignSelf: "flex-start" }}>
            {(["user", "group", "department", "members"] as const).map((kind) => (
              <button
                key={kind}
                type="button"
                className={tab === kind ? "dg-seg-active" : undefined}
                data-testid={`goal-share-tab-${kind}`}
                onClick={() => { setTab(kind); setSelectedId(""); }}
              >
                {kind === "user"
                  ? t("projects.workspace.shareTabUser")
                  : kind === "group"
                    ? t("projects.workspace.shareTabGroup")
                    : kind === "department" ? t("projects.workspace.shareTabDepartment") : t("projects.workspace.members")}
              </button>
            ))}
          </div>

          {tab === "members" ? <p>{t("projects.workspace.allNotice")}</p> : <div className="dg-inline-form-row">
            {tab === "user" ? (
              userCandidates.length > 0 ? (
                <SelectControl
                  className="dg-select"
                  value={selectedId}
                  aria-label={t("projects.workspace.sharePersonLabel")}
                  data-testid="goal-share-person-select"
                  onChange={(e) => setSelectedId(e.target.value)}
                >
                  <option value="">{t("projects.workspace.shareSelectPerson")}</option>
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
                  placeholder={t("projects.workspace.addParticipantPlaceholder")}
                  data-testid="goal-share-person-input"
                  onChange={(e) => setSelectedId(e.target.value)}
                />
              )
            ) : tab === "group" ? (
              <SelectControl
                className="dg-select"
                value={selectedId}
                aria-label={t("projects.workspace.shareTabGroup")}
                data-testid="goal-share-group-select"
                onChange={(e) => setSelectedId(e.target.value)}
              >
                <option value="">{t("projects.workspace.shareSelectGroup")}</option>
                {catalog.groups.map((g) => (
                  <option key={g.id} value={g.id}>{g.name}</option>
                ))}
              </SelectControl>
            ) : (
              <SelectControl
                className="dg-select"
                value={selectedId}
                aria-label={t("projects.workspace.shareTabDepartment")}
                data-testid="goal-share-dept-select"
                onChange={(e) => setSelectedId(e.target.value)}
              >
                <option value="">{t("projects.workspace.shareSelectDepartment")}</option>
                {catalog.departments.map((d) => (
                  <option key={d.id} value={d.id}>{d.displayPath || d.name}</option>
                ))}
              </SelectControl>
            )}

            <SelectControl
              className="dg-select"
              value={selectedRole}
              aria-label={t("projects.workspace.roleSelectLabel")}
              data-testid="goal-share-role-select"
              onChange={(e) => setSelectedRole(e.target.value as Role)}
            >
              <option value="viewer">{t("projects.workspace.shareRoleViewer")}</option>
              <option value="commenter">{t("projects.workspace.shareRoleCommenter")}</option>
              <option value="editor">{t("projects.workspace.shareRoleEditor")}</option>
              <option value="manager">{t("projects.workspace.shareManager")}</option>
            </SelectControl>
          </div>}
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button type="submit" className="dc-primary dg-btn dg-btn-sm" disabled={busy || (tab !== "members" && !selectedId.trim())} data-testid="goal-share-add-btn">
              <UserPlus size={16} aria-hidden />
              <span>{t("projects.workspace.addParticipantSubmit")}</span>
            </button>
          </div>
        </form>
      )}

      <div className="dg-list">
        {goal.participants.map((p) => (
          <div key={p.userId} className="dg-person-row">
            <div className="dg-person-meta">
              <PersonChip id={p.userId} name={p.name} size={22} />
              <span className="dg-badge dg-badge-neutral">{t(`workspace.project.role.${p.role}`)}</span>
            </div>
          </div>
        ))}

        {sharedAccess.length > 0 && (
          <>
            <div className="dg-item-meta" style={{ fontWeight: 600, marginTop: "4px" }}>
              {t("projects.workspace.shareGroupsHeading")}
            </div>
            {sharedAccess.map((g, idx) => {
              const display =
                g.subject.kind === "group"
                  ? groupNameById.get(g.subject.id) ?? g.label ?? g.subject.id
                  : g.subject.kind === DEPARTMENT_SUBJECT_KIND
                    ? deptNameById.get(g.subject.id) ?? g.label ?? g.subject.id
                    : g.subject.kind === "members" ? t("projects.workspace.members") : g.label ?? g.subject.kind;
              return (
                <div key={`${g.subject.kind}-${idx}`} className="dg-person-row" data-testid={`goal-share-grant-${g.subject.kind}`}>
                  <div className="dg-person-meta">
                    {g.subject.kind === DEPARTMENT_SUBJECT_KIND ? <Building size={16} aria-hidden /> : <Users size={16} aria-hidden />}
                    <strong style={{ fontSize: "13px" }}>{display}</strong>
                    <span className="dg-badge dg-badge-primary">{coreRoleLabel(g.role)}</span>
                  </div>
                  {isOwner && (
                    <button
                      type="button"
                      className="dg-btn dg-btn-sm dg-btn-ghost"
                      disabled={busy}
                      onClick={() => void onRevokeShare(g.subject as Subject)}
                    >
                      {t("projects.workspace.removeParticipant")}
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
          <Copy size={16} aria-hidden />
          <span>{t("projects.workspace.shareCopyLink")}</span>
        </button>
        <button type="button" className="dc-primary dg-btn dg-btn-sm" onClick={onClose}>
          {t("projects.workspace.done")}
        </button>
      </div>
    </GoalDialog>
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
    <GoalDialog id="goal-report-modal" title={t("projects.workspace.reportsHeading")} icon={<AppWindow size={24}/>} onClose={onClose}>
      <p className="dg-item-meta">{t("projects.workspace.reportsLead")}</p>

      <div className="dc-form">
        <label className="dc-field">
          <span>{t("projects.workspace.reportAudienceLabel")}</span>
          <input
            type="text"
            className="dg-input"
            value={audience}
            placeholder={t("projects.workspace.reportAudiencePlaceholder")}
            data-testid="goal-report-audience-input"
            onChange={(e) => onAudienceChange(e.target.value)}
          />
        </label>
        <label className="dc-field">
          <span>{t("projects.workspace.reportPromptLabel")}</span>
          <input
            type="text"
            className="dg-input"
            value={prompt}
            placeholder={t("projects.workspace.reportPromptPlaceholder")}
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
          <span>{busy === "report-site" ? t("projects.workspace.generating") : t("projects.workspace.generateSite")}</span>
        </button>
        <button
          type="button"
          className="dg-btn dg-btn-ghost"
          disabled={busy !== ""}
          data-testid="goal-generate-smartdoc-btn"
          onClick={() => void onGenerate("smartdoc")}
        >
          <FileText size={16} aria-hidden />
          <span>{busy === "report-smartdoc" ? t("projects.workspace.generating") : t("projects.workspace.generateSmartDoc")}</span>
        </button>
        <button
          type="button"
          className="dg-btn dg-btn-ghost"
          disabled={busy !== ""}
          data-testid="goal-generate-slide-btn"
          onClick={() => void onGenerate("slide")}
        >
          <Slideshow size={16} aria-hidden />
          <span>{busy === "report-slide" ? t("projects.workspace.generating") : t("projects.workspace.generateSlide")}</span>
        </button>
      </div>
    </GoalDialog>
  );
}

export function ProjectDashboard({
  projectId,
  files,
  view,
  currentUserId,
  locale,
  onBack,
}: {
  projectId: string;
  files: WorkspaceFile[];
  view: string | null;
  currentUserId?: string;
  locale: string;
  onBack: () => void;
}) {
  const t = useT();
  const identity = useProjectIdentity();
  const [moreOpen, setMoreOpen] = useState(false);
  const extraTab = moreTabs.find(tab => tab === view);
  const section = tabs.find(tab => tab === view) ?? "overview";
  function setSection(tab: typeof tabs[number]) {
    setMoreOpen(false);
    const path = "#/projects/p/" + encodeURIComponent(projectId);
    location.hash = tab === "overview" ? path : path + "?section=" + tab;
  }
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [goal, setGoal] = useState<ProjectRecord>();
  const [linkedDecisions, setLinkedDecisions] = useState<DecisionRecord[]>([]);
  const [findings, setFindings] = useState<GoalAdvisorFinding[]>([]);
  const [watches, setWatches] = useState<GoalWatch[]>([]);
  const [reports, setReports] = useState<GoalReportArtifact[]>([]);
  const [shares, setShares] = useState<GoalShareGrantView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  // Modals & collapsible disclosures
  const [shareOpen, setShareOpen] = useState(false);
  const [reportModalOpen, setReportModalOpen] = useState(false);
  const [otherFindingsOpen, setOtherFindingsOpen] = useState(false);
  const [watchFormOpen, setWatchFormOpen] = useState(false);

  // Inline forms
  const [watchSummary, setWatchSummary] = useState("");
  const [watchFile, setWatchFile] = useState("");
  const [watchDue, setWatchDue] = useState("");
  const [reportPrompt, setReportPrompt] = useState("");
  const [reportAudience, setReportAudience] = useState("");

  const overview = section === "overview";
  const request = useRef(0);
  const loadAll = useCallback(async () => {
    const generation = ++request.current;
    setLoading(true);
    setError("");
    try {
      const [g, fRes, wRes, rRes, sRes] = await Promise.all([
        projectApi.getGoal(projectId, displayTimeZone()),
        overview ? projectApi.listFindings(projectId).catch(() => ({ findings: [] })) : { findings: [] },
        overview ? projectApi.listWatches(projectId).catch(() => ({ watches: [] })) : { watches: [] },
        overview ? projectApi.listReports(projectId).catch(() => ({ reports: [] as GoalReportArtifact[] })) : { reports: [] },
        projectApi.listShares(projectId).catch(() => ({ ownerId: "", grants: [] as GoalShareGrantView[] })),
      ]);
      if (generation !== request.current) return;
      setGoal(g);
      setFindings(fRes.findings);
      setWatches(wRes.watches);
      setReports(rRes.reports);
      setShares(sRes.grants);
    } catch (err) {
      if (generation !== request.current) return;
      setGoal(undefined);
      setError(errorText(err));
    } finally {
      if (generation === request.current) setLoading(false);
    }
  }, [projectId, overview]);

  useEffect(() => {
    if (!goal || section !== "approvals") return;
    let active = true;
    void Promise.all(goal.decisionIds.map(id => recordsApi.get(id).catch(() => undefined))).then(records => {
      if (active) setLinkedDecisions(records.filter((d): d is DecisionRecord => Boolean(d)));
    });
    return () => { active = false; };
  }, [goal, section]);

  // A cold socket also validates the session. Give it time to start the first
  // read before falling back to HTTP, then revalidate after any coverage gap.
  const initial = useRef<number | undefined>(undefined);
  useEffect(() => {
    initial.current = window.setTimeout(() => {
      initial.current = undefined;
      void loadAll();
    }, 400);
    return () => clearTimeout(initial.current);
  }, [loadAll]);

  // A share or role can be removed in another window while this dashboard is open.
  const verifyAccess = useCallback(() => {
    const generation = ++request.current;
    void projectApi.getGoal(projectId, displayTimeZone()).then(result => {
      if (generation === request.current) setGoal(result);
    }, () => {
      if (generation === request.current) setGoal(undefined);
    }).finally(() => { if (generation === request.current) setLoading(false); });
  }, [projectId]);
  useLiveEvents(["authorization.access.changed", ...Object.values(PROJECT_EVENTS)], verifyAccess, () => {
    clearTimeout(initial.current);
    initial.current = undefined;
    void loadAll();
  });
  // A burst of task edits should refresh the projection once, even for a large import.
  const [taskRevision, setTaskRevision] = useState(0);
  const tasks = useMemo(() => new Set(goal?.bindings.filter(b => b.resource.type === "todos.item").map(b => b.resource.id)), [goal]);
  const events = useMemo(() => new Set(goal?.bindings.filter(b => sourceKind(b) === "event").map(b => b.resource.id)), [goal]);
  const followsCalendar = goal?.bindings.some(b => sourceKind(b) === "calendar");
  useLiveEvents(events.size || followsCalendar ? ["calendar.event.*"] : [], event => {
    const data = event.data as { event?: string };
    if (followsCalendar || events.has(data.event ?? "")) setTaskRevision(n => n + 1);
  });
  useLiveEvents(tasks.size ? ["todos.item.*"] : [], event => {
    const data = event.data as { item?: string; id?: string };
    if (tasks.has(data.item ?? data.id ?? "")) setTaskRevision(n => n + 1);
  });
  useEffect(() => {
    if (!taskRevision) return;
    const timer = setTimeout(verifyAccess, 500);
    return () => clearTimeout(timer);
  }, [taskRevision, verifyAccess]);
  useEffect(() => {
    window.addEventListener("focus", verifyAccess);
    return () => window.removeEventListener("focus", verifyAccess);
  }, [verifyAccess]);

  // Give the side panel a live resource reference. The reader resolves it as the current user.
  const workspaceId = goal?.workspaceId;
  useEffect(() => {
    if (!workspaceId) return;
    const resource = { workspace: workspaceId, type: PROJECT_RESOURCE_TYPE, id: projectId };
    return provideSurface(() => ({
      moduleId: "projects", providerId: providerId("projects", "project"),
      surfaceId: "#/projects/p/" + encodeURIComponent(projectId) + "?section=" + section,
      resources: [resource],
      contentRefs: [{ resource, ...capability(PROJECT_CAPABILITIES.goalGet, { projectId }, "Current project and its accessible references") }],
    }), "editor");
  }, [workspaceId, projectId, section]);

  const myParticipant = goal?.participants.find(person => person.userId === currentUserId);
  const isOwner = goal?.ownerId === currentUserId;
  const canManage = goal?.canManage ?? isOwner;
  const canCollect = goal?.state === "active" && (goal.canEdit ?? canManage);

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
        await projectApi.generateReport({
          projectId: goal.id,
          format,
          ...(reportAudience.trim() ? { audience: reportAudience.trim() } : {}),
          ...(reportPrompt.trim() ? { prompt: reportPrompt.trim() } : {}),
          ...(companionIds.length ? { companionReportIds: companionIds } : {}),
        });
        setReportModalOpen(false);
      },
      t("projects.workspace.reportGeneratedNotice"),
    );
  }

  function handleCopyGoalLink() {
    if (!goal) return;
    const url = `${location.origin}${location.pathname}#/projects/p/${encodeURIComponent(goal.id)}`;
    void navigator.clipboard?.writeText(url).catch(() => undefined);
    setNotice(t("projects.workspace.shareLinkCopied"));
  }

  if (loading && !goal) return <p className="dc-muted" role="status">{t("projects.workspace.loading")}</p>;
  if (!goal) return <p className="dc-error" role="alert">{error || t("projects.workspace.notFound")}</p>;

  const watchFiles = new Map(goal.bindings.filter(item => item.resource.type === FILE_RESOURCE)
    .map(item => [item.resource.id, item.title ?? files.find(file => file.id === item.resource.id)?.name ?? t("projects.file")]));
  const selectedFile = watchFiles.has(watchFile) ? watchFile : "";
  const { focus: focusFindings, other: otherFindings } = buildDisplayFindings(findings);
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
              {f.severity === "high" && <TriangleAlert size={14} aria-hidden />}
              <span>{t(`projects.workspace.severity.${f.severity}`)}</span>
            </span>
            {f.sourcePath === "model" && (
              <span className="dg-badge dg-badge-ai" data-testid="goal-finding-source-ai">
                {t("projects.workspace.sourceAi")}
              </span>
            )}
            <span className="dg-badge dg-badge-neutral">{t(`projects.workspace.findingKind.${f.kind}`)}</span>
            {f.status !== "open" && (
              <span className={f.status === "resolved" ? "dg-badge dg-badge-ok" : "dg-badge dg-badge-neutral"}>
                {t(`projects.workspace.findingStatus.${f.status}`)}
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
                for (const fid of f.ids) await projectApi.updateFindingStatus(goal.id, fid, "acknowledged");
              })}
            >
              {t("projects.workspace.acknowledge")}
            </button>
            <button
              type="button"
              className="dg-btn dg-btn-sm dg-btn-ghost"
              disabled={busy !== ""}
              onClick={() => void runBusy(`find-${f.id}`, async () => {
                for (const fid of f.ids) await projectApi.updateFindingStatus(goal.id, fid, "resolved");
              })}
            >
              {t("projects.workspace.resolve")}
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
                <LinkIcon size={14} aria-hidden />
                <span>{t("projects.workspace.openSourceLink")} #{idx + 1}</span>
              </a>
            ) : null;
          })}
        </div>
      )}
    </article>
  );

  return (
    <section className="dg-dashboard" data-testid="goal-dashboard" aria-labelledby="goal-dash-title">
      <header className="dg-hero">
        <div className="dg-hero-main">
          <button type="button" className="dg-back-link" onClick={onBack}>
            <ArrowLeft size={16} aria-hidden />
            <span>{t("projects.back")}</span>
          </button>
          <div className="dg-hero-title-row">
            <span className="prj-project-symbol"><FolderKanban size={20} aria-hidden/></span>
            <h1 id="goal-dash-title" className="dg-hero-title" data-testid="goal-dashboard-title">{goal.title}</h1>
            <span className={goalStateBadgeClass(goal.state)} data-testid="goal-dashboard-state">
              {t(`projects.workspace.state.${goal.state}`)}
            </span>
            {myParticipant && (
              <span className="dg-badge dg-badge-neutral" data-testid="goal-dashboard-my-role">
                {t(`workspace.project.role.${myParticipant.role}`)}
              </span>
            )}
            {goal.deadlineAt && (
              <span className="dg-badge dg-badge-neutral">
                <Clock3 size={14} aria-hidden />
                <span>{t("projects.workspace.deadlineDue", { when: formatWhen(goal.deadlineAt, locale) })}</span>
              </span>
            )}
          </div>
          {goal.summary && <p className="dg-hero-summary">{goal.summary}</p>}
        </div>

        <div className="dg-hero-actions">
          <div className="dg-share-pill">
            <span className="dg-avatar-stack">
              {visibleAvatars.map(person => <PersonChip key={person.userId} id={person.userId}
                name={person.name ?? person.email} size={24} className="prj-avatar"/>)}
            </span>
            <button type="button" data-testid={isOwner ? "goal-share-btn" : "goal-participants-btn"}
              onClick={() => setShareOpen(true)} title={t("projects.workspace.participantsHeading")}>
              {extraCollaborators > 0 && <span className="dg-avatar-more">+{extraCollaborators}</span>}
              <Share2 size={14} aria-hidden/>
              <span>{canManage ? t("projects.workspace.shareButton") : t("projects.workspace.accessButton")}</span>
            </button>
          </div>

          {canManage && goal.state === "active" && <button type="button" className="dg-btn dg-btn-ghost"
            onClick={() => setEditing(true)}>{t("projects.edit")}</button>}
          {isOwner && goal.state === "archived" && <button type="button" className="dg-btn dg-btn-ghost"
            onClick={() => setRemoving(true)}>{t("projects.delete")}</button>}
          {canCollect && (
            <button
              type="button"
              className="dc-primary dg-btn"
              disabled={busy !== ""}
              data-testid="goal-open-report-modal-btn"
              onClick={() => setReportModalOpen(true)}
            >
              <AppWindow size={16} aria-hidden />
              <span>{t("projects.workspace.generateReportCta")}</span>
            </button>
          )}
          {canManage && goal.state === "active" && (
            <button
              type="button"
              className="dg-btn dg-btn-ghost"
              disabled={busy !== ""}
              data-testid="goal-archive-btn"
              onClick={() => void runBusy("archive", async () => { await projectApi.archiveGoal(goal.id); }, t("projects.workspace.archivedNotice"))}
            >
              <Check size={16} aria-hidden />
              <span>{t("projects.archive")}</span>
            </button>
          )}
          {canManage && goal.state !== "active" && (
            <button
              type="button"
              className="dg-btn dg-btn-ghost"
              disabled={busy !== ""}
              data-testid="goal-reopen-btn"
              onClick={() => void runBusy("reopen", async () => { await projectApi.reopenGoal(goal.id); }, t("projects.workspace.reopenedNotice"))}
            >
              <RefreshCw size={16} aria-hidden />
              <span>{t("projects.reopen")}</span>
            </button>
          )}
          {!isOwner && !canCollect && (
            <button
              type="button"
              className="dg-btn dg-btn-ghost"
              data-testid="goal-copy-link-btn"
              onClick={() => void handleCopyGoalLink()}
            >
              <Copy size={16} aria-hidden />
              <span>{t("projects.workspace.shareCopyLink")}</span>
            </button>
          )}
        </div>
      </header>

      {notice && <p className="dc-status" role="status" data-testid="goal-dashboard-notice" style={{ margin: 0 }}>{notice}</p>}
      {error && <p className="dc-error" role="alert" data-testid="goal-dashboard-error" style={{ margin: 0 }}>{error}</p>}
      <nav className="prj-tabs" aria-label={goal.title}>
        {mainTabs.map(tab => <button key={tab} type="button" className="prj-tab" aria-current={section === tab ? "page" : undefined}
          onClick={() => setSection(tab)}>{t(`projects.nav.${tab}`)}</button>)}
        <Popover open={moreOpen} onOpenChange={setMoreOpen} triggerClassName={extraTab ? "prj-overflow selected" : "prj-overflow"}
          trigger={<>{extraTab ? t(`projects.nav.${extraTab}`) : t("projects.nav.more")}<ChevronDown size={16} aria-hidden/></>}>
          <div className="prj-menu">
            {moreTabs.map(tab => <button key={tab} type="button" aria-current={section === tab ? "page" : undefined}
              onClick={() => setSection(tab)}>{t(`projects.nav.${tab}`)}{tab === section && <Check size={16} aria-hidden/>}</button>)}
          </div>
        </Popover>
      </nav>
      {section === "overview" ? (
        <ProjectOverview goal={goal} files={files} watches={watches} select={setSection}
          materials={<Materials goal={goal} files={files} canEdit={canCollect} reload={loadAll}/>}
          checks={<section className="dg-card" data-testid="goal-advisor-section">
            <div className="dg-card-head">
              <div>
                <h2 className="dg-card-heading">
                  <FactCheck size={18} aria-hidden />
                  <span>{t("projects.workspace.advisorFocusHeading")}</span>
                </h2>
              </div>
              <div className="dc-chip-row">
                {focusFindings.length > 0 && (
                  <span className="dg-badge dg-badge-danger">
                    {t("projects.workspace.focusCountBadge", { count: focusFindings.length })}
                  </span>
                )}
                {canCollect && goal.state === "active" && (
                  <button
                    type="button"
                    className="dg-btn dg-btn-sm dg-btn-ghost"
                    disabled={busy !== ""}
                    data-testid="goal-run-advisor-btn"
                    onClick={() => void runBusy("advisor", async () => { await projectApi.runAdvisor(goal.id); }, t("projects.workspace.advisorCompleted"))}
                  >
                    <RefreshCw size={16} aria-hidden />
                    <span>{t("projects.workspace.runAdvisorShort")}</span>
                  </button>
                )}
              </div>
            </div>

            {focusFindings.length === 0 && otherFindings.length === 0 ? (
              <p className="dg-item-meta">{t("projects.workspace.advisorEmpty")}</p>
            ) : (
              <>
                {focusFindings.length === 0 ? (
                  <p className="dg-item-meta">{t("projects.workspace.advisorAllClear")}</p>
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
                      {otherFindingsOpen ? <ChevronDown size={16} aria-hidden /> : <ChevronRight size={16} aria-hidden />}
                      <span>{t("projects.workspace.advisorOtherToggle", { count: otherFindings.length })}</span>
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
          </section>}
        >
          <section className="dg-card">
          <div data-testid="goal-reports-section" className="dg-subblock">
            <div className="dg-subhead">
              <span className="dg-subhead-label">
                {t("projects.workspace.briefingsRailHeading", { count: reports.length })}
              </span>
              {canCollect && (
                <button
                  type="button"
                  className="dg-btn dg-btn-xs dg-btn-ghost"
                  onClick={() => setReportModalOpen(true)}
                >
                  <Plus size={16} aria-hidden />
                  <span>{t("projects.workspace.generateReportShort")}</span>
                </button>
              )}
            </div>

            {reports.length === 0 ? (
              <p className="dg-item-meta">{t("projects.workspace.reportsEmpty")}</p>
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
                      <span className="dg-badge dg-badge-primary">{t(`projects.workspace.reportFormat.${r.format}`)}</span>
                    </div>
                    <p className="dg-item-meta">
                      {t("projects.workspace.evidenceRefsCount", { count: r.evidenceRefs.length })} · {formatWhen(r.createdAt, locale)}
                    </p>
                  </article>
                ))}
              </div>
            )}
          </div>
          </section>
          <section className="dg-card">
            <div className="dg-subhead">
              <h2 id="project-reminders" tabIndex={-1} className="dg-subhead-label">{t("projects.watchList")}</h2>
              {canCollect && <button type="button" className="dg-btn dg-btn-xs dg-btn-ghost" onClick={() => setWatchFormOpen(value => !value)}>
                <Plus size={16} aria-hidden/>{t("projects.workspace.addWatchToggle")}
              </button>}
            </div>
            <div className="dg-list">
              {!watches.length && !watchFormOpen && <p className="dg-item-meta">{t("projects.watchNone")}</p>}
              {watches.map((w) => (
                <div key={w.id} className={`dg-item ${w.status === "triggered" ? "dg-item-triggered" : ""}`} data-testid={`goal-watch-${w.status}`}>
                  <div className="dg-item-top">
                    <strong className="dg-item-title">{w.conditionSummary}</strong>
                    <span className={watchStatusBadgeClass(w.status)}>{t(`projects.workspace.watchStatus.${w.status}`)}</span>
                  </div>
                  <div className="dc-chip-row">
                    <span className="dg-badge dg-badge-neutral">{t(`projects.workspace.watchKind.${w.kind}`)}</span>
                    {typeof w.target.triggerAt === "string" && <time dateTime={w.target.triggerAt}>{formatWhen(w.target.triggerAt, locale)}</time>}
                    {canCollect && w.status === "watching" && (
                      <button
                        type="button"
                        className="dg-btn dg-btn-xs dg-btn-ghost"
                        onClick={() => void runBusy(`dismiss-${w.id}`, async () => { await projectApi.dismissWatch(goal.id, w.id); })}
                      >
                        {t("projects.workspace.dismissWatch")}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
            {watchFormOpen && canCollect && (
              <form
                className="dg-inline-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!watchSummary.trim()) return;
                  void runBusy("add-watch", async () => {
                    await projectApi.createWatch({
                      projectId: goal.id,
                      ...(goal.primaryDecisionId ? { decisionId: goal.primaryDecisionId } : {}),
                      kind: selectedFile ? "file_change" : "date",
                      target: selectedFile
                        ? { resourceType: FILE_RESOURCE, resourceId: selectedFile }
                        : { triggerAt: reminderInstant(watchDue) },
                      conditionSummary: watchSummary.trim(),
                    });
                    setWatchSummary("");
                    setWatchFile("");
                    setWatchDue("");
                    setWatchFormOpen(false);
                  });
                }}
              >
                <input
                  type="text"
                  className="dg-input"
                  value={watchSummary}
                  placeholder={t("projects.workspace.watchPlaceholder")}
                  onChange={(e) => setWatchSummary(e.target.value)}
                />
                {watchFiles.size > 0 && <SelectControl aria-label={t("projects.watchTarget")} value={selectedFile}
                  onChange={event => setWatchFile(event.target.value)}>
                  <option value="">{t("projects.watchTime")}</option>
                  {[...watchFiles].map(([id, name]) => <option key={id} value={id}>{t("projects.watchChanges", { name })}</option>)}
                </SelectControl>}
                {!selectedFile && <input required
                  type="datetime-local"
                  className="dg-input"
                  value={watchDue}
                  aria-label={t("projects.workspace.watchDateLabel")}
                  onChange={(e) => setWatchDue(e.target.value)}
                />}
                <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                  <button type="button" className="dg-btn dg-btn-sm dg-btn-ghost" onClick={() => setWatchFormOpen(false)}>
                    {t("projects.workspace.cancel")}
                  </button>
                  <button type="submit" className="dc-primary dg-btn dg-btn-sm" disabled={busy !== "" || !watchSummary.trim() || (!selectedFile && !watchDue)}>
                    {t("projects.workspace.addWatchSubmit")}
                  </button>
                </div>
              </form>
            )}
          </section>
        </ProjectOverview>
      ) : section === "graph" ? (
        <ProjectGraph goal={goal} refresh={verifyAccess}/>
      ) : section === "people" ? (
        <Stakeholders goal={goal} currentUserId={currentUserId} reload={loadAll}/>
      ) : section === "approvals" ? <>
        <ProjectApprovals goal={goal} canEdit={canCollect} reload={loadAll}/>
        {linkedDecisions.length > 0 && <section className="dg-card">
          <h2 className="dg-card-heading">{t("projects.register")}</h2>
              <div className="dg-list">
                {linkedDecisions.map((d) => (
                  <article key={d.id} className="dg-item" data-testid={`goal-linked-decision-${d.id}`}>
                    <div className="dg-item-top">
                      <a className="dg-item-title" href={`#/projects/${encodeURIComponent(d.id)}`}>
                        {d.question}
                      </a>
                      <span className={decisionStateBadgeClass(d.state)}>{t(`projects.state.${d.state}`)}</span>
                    </div>
                    {d.choice && (
                      <p className="dg-item-meta">
                        {t("projects.workspace.decidedSummary", {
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
                              <LinkIcon size={14} aria-hidden />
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
              </div>
        </section>}
      </> : <ProjectSections editProject={() => setEditing(true)} key={section} section={section} goal={goal} canEdit={canCollect} reload={loadAll}/>}
      {editing && <ProjectForm workspaceId={goal.workspaceId} project={goal} close={() => setEditing(false)}
        saved={() => { setEditing(false); void loadAll(); }}/>}
      {removing && <Dialog title={t("projects.delete")} className="prj-dialog" onClose={() => setRemoving(false)}>
        <p>{t("projects.deleteNote")}</p>
        <div className="dialog-actions">
          <button type="button" className="text-button" disabled={!!busy} onClick={() => setRemoving(false)}>{t("workspace.cancel")}</button>
          <button type="button" className="primary" disabled={!!busy} onClick={async () => {
            setBusy("delete");
            try {
              await projectApi.remove(goal.id, goal.version);
              void identity.refresh();
              onBack();
            } catch (reason) {
              setBusy("");
              setRemoving(false);
              setError(errorText(reason));
            }
          }}>{t("projects.delete")}</button>
        </div>
      </Dialog>}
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
          isOwner={canManage}
          busy={busy !== ""}
          onCopyLink={handleCopyGoalLink}
          onClose={() => setShareOpen(false)}
          onGrantShare={async (subject, role) => {
            await runBusy(
              "share-grant",
              async () => { await projectApi.grantShare(goal.id, subject, role); },
              t("projects.workspace.shareUpdatedNotice"),
            );
          }}
          onRevokeShare={async (subject) => {
            await runBusy(
              "share-revoke",
              async () => { await projectApi.revokeShare(goal.id, subject); },
              t("projects.workspace.shareUpdatedNotice"),
            );
          }}
        />
      )}
    </section>
  );
}
