import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { TransferPreview } from "./MemberPolicies";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { useT } from "@open-workspace/client-core/i18n";
import { PersonChip, PersonName } from "@open-workspace/client-core/people/PersonCard";
import { Modal } from "@open-workspace/client-core/shell";
import { provideAdminSurface } from "@open-workspace/client-core/surface";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import {
  Archive, Building, ChevronDown, ChevronRight, FolderInput, FolderPlus, GitBranch, MessageSquare, PenLine, Plus, RefreshCw, ShieldCheck, Upload, Users as UsersIcon,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  departmentCapabilities, isDescendantPath,
  type AdminScope, type CsvDepartmentImportResult, type DelegatableAdminPrivilege, type Department, type DepartmentMember,
} from "@open-workspace/core/departments";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import type { AdminRoleAssignment } from "@open-workspace/core/admin-roles";
import { DepartmentMail } from "./DepartmentMail";
import type { Group, Member } from "@open-workspace/core/organization";
import { capability, Failure, FormDialog, HeadsDialog, Heading, useAnswer, useReader, useRefusal } from "./shared";

/*
 * Directory › Departments (BP51 Step A; DEP-030): manages the organization's rooted department tree,
 * department heads, primary and secondary member department assignments, and member profile fields
 * (title, manager, employee id, cost center).
 */

interface TreeNode {
  department: Department;
  children: TreeNode[];
}

function buildTree(departments: readonly Department[]): TreeNode[] {
  const byId = new Map<string, TreeNode>();
  for (const department of departments) byId.set(department.id, { department, children: [] });
  const roots: TreeNode[] = [];
  for (const department of departments) {
    const node = byId.get(department.id)!;
    const parent = department.parentId ? byId.get(department.parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const sortNodes = (nodes: TreeNode[]) => {
    nodes.sort((a, b) =>
      a.department.sortOrder - b.department.sortOrder
      || a.department.name.localeCompare(b.department.name, undefined, { sensitivity: "base" })
      || a.department.id.localeCompare(b.department.id));
    for (const node of nodes) sortNodes(node.children);
  };
  sortNodes(roots);
  return roots;
}

function filterTree(nodes: readonly TreeNode[], query: string): TreeNode[] {
  const cleaned = query.trim().toLowerCase();
  if (!cleaned) return [...nodes];
  const keep = (node: TreeNode): TreeNode | undefined => {
    const children = node.children.map(keep).filter((child): child is TreeNode => Boolean(child));
    const matches = node.department.name.toLowerCase().includes(cleaned)
      || (node.department.code?.toLowerCase().includes(cleaned) ?? false)
      || (node.department.displayPath?.toLowerCase().includes(cleaned) ?? false);
    if (matches || children.length > 0) return { department: node.department, children };
    return undefined;
  };
  return nodes.map(keep).filter((node): node is TreeNode => Boolean(node));
}

const unitsPath = "#/admin/p/organization.units";

function departmentFromRoute(route: string): string | undefined {
  const first = route.split("/")[0];
  if (!first) return undefined;
  try { return decodeURIComponent(first); } catch { return undefined; }
}

function hasDelegatedPrivilege(
  scopes: readonly AdminScope[] | undefined,
  department: Department | undefined,
  departmentsById: ReadonlyMap<string, Department>,
  privilege: DelegatableAdminPrivilege,
  requireDescendants = false,
): boolean {
  if (!scopes?.length || !department) return false;
  return scopes.some((scope) =>
    scope.privileges.includes(privilege)
    && scope.scopes.some((target) => {
      const root = departmentsById.get(target.departmentId);
      if (!root || root.state !== "active" || requireDescendants && !target.includeDescendants) return false;
      return target.includeDescendants ? isDescendantPath(department.path, root.path) : department.id === root.id;
    }),
  );
}

export default function Departments({ route, delegatedScopes }: AdminPageProps) {
  const t = useT();
  const idPrefix = useId();
  const reader = useReader(adminPrivilegeIds.departmentsManage);
  const refusal = useRefusal();
  const refusalRef = useRef(refusal);
  refusalRef.current = refusal;

  const routeDeptId = departmentFromRoute(route);
  const [departments, setDepartments] = useState<Department[]>();
  const [members, setMembers] = useState<Member[]>([]);
  const [roleAssignments, setRoleAssignments] = useState<AdminRoleAssignment[]>([]);
  const [selectedId, setSelectedId] = useState<string | undefined>(routeDeptId);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [includeDescendants, setIncludeDescendants] = useState(true);
  const [onlyNoManager, setOnlyNoManager] = useState(false);
  const [draggedId, setDraggedId] = useState<string | undefined>();
  const [dragOverId, setDragOverId] = useState<string | "root" | undefined>();
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [roster, setRoster] = useState<{ id: string; members: DepartmentMember[] }>();
  const membersRequest = useRef(0);
  const allMembers = roster?.id === selectedId ? roster?.members : undefined;
  const deptMembers = useMemo(() => includeDescendants ? allMembers : allMembers?.filter(member => member.departmentId === selectedId), [allMembers, includeDescendants, selectedId]);
  const [failure, setFailure] = useState("");
  const [membersFailure, setMembersFailure] = useState("");

  useEffect(() => {
    if (routeDeptId) setSelectedId(routeDeptId);
  }, [routeDeptId]);

  useEffect(() => provideAdminSurface({
    app: "admin",
    page: unitsPath.slice("#/admin/p/".length),
    ...(selectedId ? { selectedDepartmentId: selectedId } : {}),
  }, selectedId ? `${unitsPath}/${encodeURIComponent(selectedId)}` : unitsPath, "editor"), [selectedId]);

  const selectDepartment = useCallback((id: string) => {
    setSelectedId(id);
    const nextHash = `${unitsPath}/${encodeURIComponent(id)}`;
    if (location.hash !== nextHash) location.hash = nextHash;
  }, []);

  // Dialog states
  const [creatingParent, setCreatingParent] = useState<Department | null | undefined>(undefined);
  const [editing, setEditing] = useState<Department>();
  const [moving, setMoving] = useState<Department>();
  const [archiving, setArchiving] = useState<Department>();
  const [editingHeads, setEditingHeads] = useState<Department>();
  const [assigningMember, setAssigningMember] = useState<{ member?: Member; defaultPrimary?: string }>();
  const [editingProfile, setEditingProfile] = useState<Member>();
  const [importingCsv, setImportingCsv] = useState(false);
  const [appointHeads, setAppointHeads] = useState(false);
  const [spaceOwner, setSpaceOwner] = useState("");
  const [spaceManagers, setSpaceManagers] = useState<string[]>([]);
  const [disconnecting, setDisconnecting] = useState(false);
  const [managerSearch, setManagerSearch] = useState("");
  const resetAppointments = () => {
    setAppointHeads(false);
    setSpaceOwner("");
    setSpaceManagers([]);
    setManagerSearch("");
    setDisconnecting(false);
    setSpaceFailure("");
  };
  useEffect(resetAppointments, [selectedId]);
  const [spaceBusy, setSpaceBusy] = useState(false);
  const [spaceFailure, setSpaceFailure] = useState("");

  const loadTree = useCallback(async () => {
    const [deptRes, memberRes, assignRes] = await Promise.all([
      capability<{ departments: Department[] }>(departmentCapabilities.list.id, { includeArchived }),
      capability<Member[]>("organization.member.list", {}),
      capability<{ assignments: AdminRoleAssignment[] }>("admin.role.assignment.list", {})
        .catch(() => capability<{ assignments: AdminRoleAssignment[] }>("admin.role.assignment.list", { mine: true }))
        .catch(() => ({ assignments: [] as AdminRoleAssignment[] })),
    ]);
    setDepartments(deptRes.departments);
    setMembers(memberRes);
    setRoleAssignments(assignRes.assignments ?? []);
    setFailure("");
    setSelectedId((current) => {
      if (current && deptRes.departments.some((entry) => entry.id === current)) return current;
      return deptRes.departments[0]?.id;
    });
  }, [includeArchived]);

  useEffect(() => {
    loadTree().catch((error: unknown) => setFailure(refusalRef.current(error)));
  }, [loadTree]);

  const loadMembers = useCallback(async () => {
    const revision = ++membersRequest.current;
    if (!selectedId) {
      setRoster(undefined);
      return;
    }
    try {
      const answer = await capability<{ members: DepartmentMember[] }>(departmentCapabilities.members.id, {
        // The member table's filter must never change who can manage a linked space.
        id: selectedId, includeDescendants: true,
      });
      if (revision !== membersRequest.current) return;
      setRoster({ id: selectedId, members: answer.members });
      setMembersFailure("");
    } catch (error) {
      if (revision !== membersRequest.current) return;
      setRoster(undefined);
      setMembersFailure(refusalRef.current(error));
    }
  }, [selectedId]);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  const reloadAll = useCallback(async () => {
    await loadTree();
    await loadMembers();
  }, [loadTree, loadMembers]);

  const allDepartments = departments ?? [];
  const activeDepartments = useMemo(
    () => allDepartments.filter((entry) => entry.state === "active"),
    [allDepartments],
  );
  const departmentsById = useMemo(
    () => new Map(allDepartments.map((entry) => [entry.id, entry])),
    [allDepartments],
  );
  const membersById = useMemo(
    () => new Map(members.map((member) => [member.userId, member])),
    [members],
  );
  const tree = useMemo(() => filterTree(buildTree(allDepartments), search), [allDepartments, search]);
  const selected = allDepartments.find((entry) => entry.id === selectedId);
  const spaceTree = selected?.chatSpaceIncludeDescendants ?? reader.administrator;
  const candidates = [...new Map((allMembers ?? []).filter(member =>
    (spaceTree || member.departmentId === selectedId) && membersById.get(member.memberId)?.state === "active" && membersById.get(member.memberId)?.role !== "guest",
  ).map(member => [member.memberId, member])).values()];
  const managerOptions = candidates.filter(person => person.memberId !== spaceOwner &&
    [person.name, membersById.get(person.memberId)?.email].some(value => value?.toLowerCase().includes(managerSearch.trim().toLowerCase())));
  const canManageSpace = reader.holds(adminPrivilegeIds.groupsDepartment) || hasDelegatedPrivilege(delegatedScopes, selected, departmentsById, "groups.department", spaceTree);
  const canManageMail = reader.holds(adminPrivilegeIds.groupsDepartment) || hasDelegatedPrivilege(delegatedScopes, selected, departmentsById, "groups.department", true);
  const showDepartmentMail = canManageMail && !!selected?.groupId;
  const mailGroups = useAnswer<Group[]>(showDepartmentMail ? "organization.group.list" : undefined);
  const departmentGroup = mailGroups.answer?.find(group => group.id === selected?.groupId);
  const canManageSelected = reader.administers || hasDelegatedPrivilege(delegatedScopes, selected, departmentsById, "departments.manage");
  const canManageMembership = reader.holds(adminPrivilegeIds.departmentsMembership) || hasDelegatedPrivilege(delegatedScopes, selected, departmentsById, "departments.membership");
  const canManagePeople = reader.holds(adminPrivilegeIds.peopleManage) || hasDelegatedPrivilege(delegatedScopes, selected, departmentsById, "people.manage");
  const canEditPolicies = reader.holds(adminPrivilegeIds.settingsDepartment, adminPrivilegeIds.adminSettingsManage) || hasDelegatedPrivilege(delegatedScopes, selected, departmentsById, "settings.department");
  const canImportCsv = reader.administers || Boolean(delegatedScopes?.length);

  const coveringAdmins = useMemo(() => {
    if (!selected || selected.state !== "active") return [];
    return roleAssignments.flatMap((assignment) => {
      if (assignment.scopeKind !== "department") return [];
      const matchingScope = assignment.scopes.find((target) => {
        const root = departmentsById.get(target.departmentId);
        if (!root || root.state !== "active") return false;
        return target.includeDescendants ? isDescendantPath(selected.path, root.path) : selected.id === root.id;
      });
      if (!matchingScope) return [];
      const root = departmentsById.get(matchingScope.departmentId);
      return [{
        assignment,
        scopePath: root?.displayPath ?? (root ? `/${root.name}` : matchingScope.departmentId),
        inherited: matchingScope.departmentId !== selected.id,
      }];
    });
  }, [roleAssignments, selected, departmentsById]);

  const noManagerCount = useMemo(
    () => (deptMembers ?? []).filter((entry) => !entry.managerId).length,
    [deptMembers],
  );
  const visibleDeptMembers = useMemo(
    () => (onlyNoManager ? (deptMembers ?? []).filter((entry) => !entry.managerId) : (deptMembers ?? [])),
    [deptMembers, onlyNoManager],
  );

  const dropMove = async (sourceId: string, destinationParentId: string | null) => {
    const source = departmentsById.get(sourceId);
    if (!source || source.state !== "active") return;
    if (destinationParentId === source.id || source.parentId === destinationParentId) return;
    if (destinationParentId) {
      const dest = departmentsById.get(destinationParentId);
      if (!dest || dest.state !== "active" || isDescendantPath(dest.path, source.path)) return;
    }
    setFailure("");
    try {
      await capability(departmentCapabilities.move.id, {
        id: source.id,
        parentId: destinationParentId,
        expectedVersion: source.version,
      });
      await reloadAll();
    } catch (error) {
      setFailure(refusalRef.current(error));
    }
  };

  const toggleChatSpace = async (enabled: boolean) => {
    if (!selected) return;
    if (spaceBusy) return;
    setSpaceBusy(true);
    setSpaceFailure("");
    try {
      await capability<Department>(departmentCapabilities.setChatSpace.id, {
        id: selected.id,
        enabled,
        includeDescendants: spaceTree,
        ...(enabled && { appointHeads, managerIds: spaceManagers, ...(spaceOwner ? { ownerId: spaceOwner } : {}) }),
      });
      resetAppointments();
      await reloadAll();
    } catch (error) {
      if (!enabled) throw error;
      setSpaceFailure(refusalRef.current(error));
    } finally {
      setSpaceBusy(false);
    }
  };

  const toggleCollapse = (id: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const renderNode = (node: TreeNode, depth: number) => {
    const { department, children } = node;
    const isExpanded = !collapsed.has(department.id) || Boolean(search.trim());
    const isSelected = department.id === selectedId;
    const canDragNode = department.state === "active"
      && (reader.administers || hasDelegatedPrivilege(delegatedScopes, department, departmentsById, "departments.manage"));
    const draggedDept = draggedId ? departmentsById.get(draggedId) : undefined;
    const canDropHere = Boolean(
      draggedDept
      && draggedDept.id !== department.id
      && department.state === "active"
      && !isDescendantPath(department.path, draggedDept.path),
    );
    return <li key={department.id} role="treeitem" aria-selected={isSelected}
      aria-expanded={children.length > 0 ? isExpanded : undefined}>
      <div
        className={`og-dept-row${isSelected ? " selected" : ""}${department.state === "archived" ? " archived" : ""}${dragOverId === department.id ? " drag-over" : ""}`}
        style={{ paddingInlineStart: `${8 + depth * 20}px` }}
        draggable={canDragNode}
        data-dept-id={department.id}
        onDragStart={(event) => {
          if (!canDragNode) return;
          setDraggedId(department.id);
          event.dataTransfer.setData("text/plain", department.id);
          event.dataTransfer.effectAllowed = "move";
        }}
        onDragOver={(event) => {
          if (!canDropHere) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          if (dragOverId !== department.id) setDragOverId(department.id);
        }}
        onDragLeave={() => {
          if (dragOverId === department.id) setDragOverId(undefined);
        }}
        onDrop={(event) => {
          event.preventDefault();
          const sourceId = draggedId || event.dataTransfer.getData("text/plain");
          setDraggedId(undefined);
          setDragOverId(undefined);
          if (sourceId) void dropMove(sourceId, department.id);
        }}
        onDragEnd={() => { setDraggedId(undefined); setDragOverId(undefined); }}
      >
        {children.length > 0
          ? <button type="button" className="og-dept-toggle"
              aria-label={isExpanded ? t("organization.departments.collapse", { name: department.name }) : t("organization.departments.expand", { name: department.name })}
              onClick={() => toggleCollapse(department.id)}>
              {isExpanded ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}
            </button>
          : <span className="og-dept-toggle-spacer" aria-hidden="true"/>}
        <button type="button" className="og-dept-select" onClick={() => selectDepartment(department.id)}>
          <Building size={16}/>
          <span className="og-dept-name">{department.name}</span>
          {department.code && <span className="og-dept-code">{department.code}</span>}
          {department.state === "archived" && <span className="og-dept-badge archived">{t("organization.departments.archived")}</span>}
          <span className="og-dept-count" title={t("organization.departments.directCount", { count: department.directMemberCount ?? 0 })}>
            {department.directMemberCount ?? 0}
          </span>
        </button>
      </div>
      {children.length > 0 && isExpanded && <ul role="group" className="og-dept-group">
        {children.map((child) => renderNode(child, depth + 1))}
      </ul>}
    </li>;
  };

  return <>
    <Heading title={t("organization.departments.title")} lead={t("organization.departments.lead")}>
      <a className="ad-button" href="#/admin/p/organization.orgchart">
        <GitBranch size={16}/>{t("organization.departments.openOrgChart")}
      </a>
      {canImportCsv && <button type="button" className="ad-button" onClick={() => setImportingCsv(true)}>
        <Upload size={16}/>{t("organization.departments.importCsv")}
      </button>}
      {reader.administers && <button type="button" className="ad-button primary" onClick={() => setCreatingParent(null)}>
        <Plus size={16}/>{t("organization.departments.create")}
      </button>}
    </Heading>
    <Failure text={failure}/>
    {!departments && !failure && <LoadingBar label={t("organization.loading")}/>}

    {departments && (allDepartments.length === 0 && !includeArchived
      ? <div className="og-dept-empty">
          <p className="ad-message">{t("organization.departments.none")}</p>
          <label className="og-check">
            <input type="checkbox" checked={includeArchived} onChange={(event) => setIncludeArchived(event.target.checked)}/>
            <span>{t("organization.departments.showArchived")}</span>
          </label>
        </div>
      : <div className="og-dept-layout">
          <aside className="og-dept-tree-pane" aria-label={t("organization.departments.tree")}>
            <div className="og-dept-search">
              <label className="og-hidden" htmlFor={`${idPrefix}-search`}>{t("organization.departments.search")}</label>
              <input id={`${idPrefix}-search`} type="search" className="ad-input" value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={t("organization.departments.searchPlaceholder")}/>
            </div>
            <label className="og-check og-dept-filter">
              <input type="checkbox" checked={includeArchived} onChange={(event) => setIncludeArchived(event.target.checked)}/>
              <span>{t("organization.departments.showArchived")}</span>
            </label>
            {draggedId && reader.administers && (
              <div
                className={`og-dept-root-drop${dragOverId === "root" ? " drag-over" : ""}`}
                onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; if (dragOverId !== "root") setDragOverId("root"); }}
                onDragLeave={() => { if (dragOverId === "root") setDragOverId(undefined); }}
                onDrop={(event) => {
                  event.preventDefault();
                  const sourceId = draggedId || event.dataTransfer.getData("text/plain");
                  setDraggedId(undefined);
                  setDragOverId(undefined);
                  if (sourceId) void dropMove(sourceId, null);
                }}
              >
                {t("organization.departments.dropTopLevel")}
              </div>
            )}
            {tree.length === 0
              ? <p className="ad-message">{t("organization.departments.noMatches")}</p>
              : <ul role="tree" className="og-dept-tree" aria-label={t("organization.departments.tree")}>
                  {tree.map((node) => renderNode(node, 0))}
                </ul>}
          </aside>

          <section className="og-dept-detail" aria-label={t("organization.departments.details")}>
            {!selected
              ? <p className="ad-message">{t("organization.departments.selectPrompt")}</p>
              : <>
                  <div className="og-dept-detail-head">
                    <div>
                      <h2>{selected.name}</h2>
                      <p className="og-dept-meta">
                        <span>{selected.displayPath ?? `/${selected.name}`}</span>
                        {selected.code && <> · <code>{selected.code}</code></>}
                        {selected.state === "archived" && <> · <span className="og-dept-badge archived">{t("organization.departments.archived")}</span></>}
                      </p>
                    </div>
                    {selected.state === "active" && (canManageSelected || canEditPolicies) && <div className="og-dept-actions">
                      {canEditPolicies && <a className="ad-button" href={`${unitsPath}/${encodeURIComponent(selected.id)}`}>
                        <ShieldCheck size={16}/>{t("organization.departments.policies")}
                      </a>}
                      {canManageSelected && <>
                        <button type="button" className="ad-button" onClick={() => setCreatingParent(selected)}>
                          <FolderPlus size={16}/>{t("organization.departments.addSub")}
                        </button>
                        <button type="button" className="ad-button" onClick={() => setEditing(selected)}>
                          <PenLine size={16}/>{t("organization.departments.edit")}
                        </button>
                        <button type="button" className="ad-button" onClick={() => setMoving(selected)}>
                          <FolderInput size={16}/>{t("organization.departments.move")}
                        </button>
                        <button type="button" className="ad-button" onClick={() => setArchiving(selected)}>
                          <Archive size={16}/>{t("organization.departments.archive")}
                        </button>
                      </>}
                    </div>}
                  </div>

                  {selected.state === "active" && (selected.groupId || selected.directGroupId) && (
                    <div className="og-dept-card">
                      <div className="og-dept-subhead">
                        <h3>{t("organization.departments.autoGroups")}</h3>
                        <span className="og-dept-badge">{t("organization.departments.autoSyncedBadge")}</span>
                      </div>
                      <p className="og-hint">{t("organization.departments.autoGroupsLead")}</p>
                      <div className="og-dept-group-links">
                        {selected.groupId && (
                          <a className="ad-button" href={`${reader.holds(adminPrivilegeIds.organizationGroupsManage) ? "#/admin/p/organization.groups" : "#/groups"}/${encodeURIComponent(selected.groupId)}`}>
                            <UsersIcon size={16}/>{t("organization.departments.groupSubtree")}
                          </a>
                        )}
                        {selected.directGroupId && (
                          <a className="ad-button" href={`${reader.holds(adminPrivilegeIds.organizationGroupsManage) ? "#/admin/p/organization.groups" : "#/groups"}/${encodeURIComponent(selected.directGroupId)}`}>
                            <UsersIcon size={16}/>{t("organization.departments.groupDirect")}
                          </a>
                        )}
                      </div>
                      {canManageMail && <Failure text={mailGroups.failure}/>}
                      {canManageMail && departmentGroup && <DepartmentMail key={departmentGroup.id} group={departmentGroup} saved={mailGroups.reload}/>}
                    </div>
                  )}

                  {selected.state === "active" && (
                    <div className="og-dept-card">
                      <div className="og-dept-subhead">
                        <h3><MessageSquare size={16}/> {t("organization.departments.chatSpace")}</h3>
                        {canManageSpace && <div className="og-dept-actions">
                          {selected.chatSpaceId ? <>
                            <button type="button" className="ad-button" disabled={spaceBusy} onClick={() => void toggleChatSpace(true)}>
                              <RefreshCw size={16}/>{t("organization.departments.chatSpaceSync")}
                            </button>
                            <button type="button" className="ad-button" disabled={spaceBusy} onClick={() => setDisconnecting(true)}>
                              {t("organization.departments.chatSpaceDisable")}
                            </button>
                          </> : (
                            <button type="button" className="ad-button" disabled={spaceBusy} onClick={() => void toggleChatSpace(true)}>
                              <MessageSquare size={16}/>{t("organization.departments.chatSpaceEnable")}
                            </button>
                          )}
                        </div>}
                      </div>
                      <p className="og-hint">{t("organization.departments.chatSpaceLead")}</p>
                      {canManageSpace && candidates.length > 0 && <details className="og-space-roles" key={selected.id} open={!selected.chatSpaceId}>
                        <summary>{t("organization.departments.spaceRoles")}</summary>
                        <p className="og-hint">{t(selected.chatSpaceId ? "organization.departments.rolesHelp" : "organization.departments.spaceRolesLead")}</p>
                        <label className="og-field">{t("organization.groups.role.owner")}
                          <SelectControl aria-label={t("organization.groups.role.owner")} disabled={spaceBusy} value={spaceOwner} onChange={event => {
                            const owner = event.target.value;
                            setSpaceOwner(owner);
                            setSpaceManagers(current => current.filter(id => id !== owner));
                          }}>
                            <option value="">{t(selected.chatSpaceId ? "organization.departments.keepOwner" : "organization.departments.chooseOwner")}</option>
                            {candidates.map(person => <option key={person.memberId} value={person.memberId}>{person.name}</option>)}
                          </SelectControl>
                        </label>
                        <fieldset className="og-dept-checklist">
                          <legend>{t(selected.chatSpaceId ? "organization.departments.addManagers" : "organization.groups.role.manager")}</legend>
                          <input type="search" className="ad-input" placeholder={t("organization.groups.searchMembers")}
                            aria-label={t("organization.groups.searchMembers")} value={managerSearch} onChange={event => setManagerSearch(event.target.value)}/>
                          {managerOptions.length === 0 && <p className="og-hint">{t("organization.groups.noMatchingMembers")}</p>}
                          {managerOptions.map(({ memberId, name }) => <label className="og-check" key={memberId}>
                            <input type="checkbox" disabled={spaceBusy} checked={spaceManagers.includes(memberId)} onChange={() =>
                              setSpaceManagers(current => current.includes(memberId) ? current.filter(id => id !== memberId) : [...current, memberId])}/>
                            <span><PersonChip id={memberId} name={name}/> <small>{membersById.get(memberId)?.email}</small></span>
                          </label>)}
                        </fieldset>
                        {selected.chatSpaceId && spaceOwner && <p className="og-hint">{t("organization.departments.changeOwner")}</p>}
                      </details>}
                      {canManageSpace && selected.heads?.some(head => candidates.some(candidate => candidate.memberId === head.memberId)) && <label className="og-check">
                        <input type="checkbox" checked={appointHeads} onChange={event => setAppointHeads(event.target.checked)}/>
                        <span>{t("organization.departments.appointHeads")}</span>
                      </label>}
                      {selected.chatSpaceId
                        ? <p className="og-dept-meta">
                            <span className="og-dept-badge primary">{t("organization.departments.chatSpaceActive")}</span>
                          </p>
                        : <p className="og-hint">{t("organization.departments.chatSpaceOff")}</p>}
                      {canManageSpace && allMembers && !candidates.length && <p className="og-hint">{t("organization.departments.noSpaceMembers")}</p>}
                      {disconnecting && <FormDialog title={t("organization.departments.chatSpaceDisable")} action={t("organization.departments.chatSpaceDisable")}
                        destructive onClose={() => setDisconnecting(false)} onSubmit={() => toggleChatSpace(false)}>
                        <p>{t("organization.departments.disconnectHelp", { name: selected.name })}</p>
                      </FormDialog>}
                      <Failure text={spaceFailure}/>
                    </div>
                  )}

                  <div className="og-dept-card">
                    <div className="og-dept-subhead">
                      <h3>{t("organization.departments.heads")}</h3>
                      {canManageSelected && selected.state === "active" && <button type="button" className="ad-button" onClick={() => setEditingHeads(selected)}>
                        {t("organization.departments.manageHeads")}
                      </button>}
                    </div>
                    {selected.heads && selected.heads.length > 0
                      ? <ul className="og-dept-heads">
                          {selected.heads.map((head) => <li key={head.memberId} className="og-dept-head-chip">
                            <PersonChip id={head.memberId} name={head.name} picture={head.picture} size={24}/>
                            {head.email && <small>{head.email}</small>}
                          </li>)}
                        </ul>
                      : <p className="og-hint">{t("organization.departments.noHeads")}</p>}
                  </div>

                  {selected.state === "active" && (
                    <div className="og-dept-card" aria-label={t("organization.departments.adminsHeading")}>
                      <div className="og-dept-subhead">
                        <h3><ShieldCheck size={16}/> {t("organization.departments.adminsHeading")}</h3>
                        {reader.holds(adminPrivilegeIds.adminRolesManage) && (
                          <a className="ad-button" href="#/admin/p/console.roles">
                            {t("organization.departments.manageAdmins")}
                          </a>
                        )}
                      </div>
                      {coveringAdmins.length > 0
                        ? <ul className="og-dept-heads">
                            {coveringAdmins.map(({ assignment, scopePath, inherited }) => (
                              <li key={assignment.id} className="og-dept-head-chip">
                                {assignment.principalKind === "user" ? <PersonChip id={assignment.principalId} name={assignment.principalName}/> : <strong>{assignment.principalName ?? assignment.principalId}</strong>}
                                <span className="og-dept-badge primary">{assignment.roleName ?? assignment.roleId}</span>
                                <small>{inherited ? t("organization.departments.adminInheritedFrom", { path: scopePath }) : scopePath}</small>
                              </li>
                            ))}
                          </ul>
                        : <p className="og-hint">{t("organization.departments.noAdmins")}</p>}
                    </div>
                  )}

                  <div className="og-dept-card">
                    <div className="og-dept-subhead">
                      <h3>{t("organization.departments.members")}</h3>
                      <div className="og-dept-actions">
                        <label className="og-check og-dept-inline-check">
                          <input type="checkbox" checked={includeDescendants}
                            onChange={(event) => setIncludeDescendants(event.target.checked)}/>
                          <span>{t("organization.departments.includeDescendants")}</span>
                        </label>
                        <label className="og-check og-dept-inline-check">
                          <input type="checkbox" checked={onlyNoManager}
                            onChange={(event) => setOnlyNoManager(event.target.checked)}/>
                          <span>{t("organization.departments.onlyNoManager", { count: noManagerCount })}</span>
                        </label>
                        {canManageMembership && selected.state === "active" && <button type="button" className="ad-button primary"
                          onClick={() => setAssigningMember({ defaultPrimary: selected.id })}>
                          <UsersIcon size={16}/>{t("organization.departments.assignMember")}
                        </button>}
                      </div>
                    </div>
                    <Failure text={membersFailure}/>
                    {deptMembers && (visibleDeptMembers.length === 0
                      ? <p className="ad-message">{t("organization.departments.noMembers")}</p>
                      : <div className="ad-scroll"><table className="ad-table ad-records og-table og-dept-members" aria-label={t("organization.departments.members")}>
                          <thead><tr>
                            <th>{t("organization.name")}</th>
                            <th>{t("organization.departments.membership")}</th>
                            <th>{t("organization.departments.memberTitle")}</th>
                            <th>{t("organization.departments.manager")}</th>
                            {(canManageMembership || canManagePeople) && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
                          </tr></thead>
                          <tbody>{visibleDeptMembers.map((entry) => {
                            const fullMember = membersById.get(entry.memberId);
                            const manager = entry.managerId ? membersById.get(entry.managerId) : undefined;
                            return <tr key={`${entry.departmentId}:${entry.memberId}`}>
                              <td className="ad-record-title"><span className="og-person">
                                <PersonChip id={entry.memberId} name={entry.name} picture={entry.picture} size={28} avatarOnly defer/>
                                <span>
                                  <PersonName id={entry.memberId} entry={{ name: entry.name }}/>
                                  {entry.email && <small className="og-reading" title={entry.email}>{entry.email}</small>}
                                </span>
                              </span></td>
                              <td data-label={t("organization.departments.membership")}>
                                <span className={`og-dept-badge${entry.isPrimary ? " primary" : ""}`}>
                                  {entry.isPrimary ? t("organization.departments.primary") : t("organization.departments.secondary")}
                                </span>
                                <small className="og-reading">{entry.departmentPath ?? entry.departmentName ?? ""}</small>
                              </td>
                              <td data-label={t("organization.departments.memberTitle")}>{entry.title ?? "—"}</td>
                              <td data-label={t("organization.departments.manager")}>{manager ? <PersonChip id={manager.userId} name={manager.name} size={22}/> : <span className="og-dept-badge">{t("organization.departments.noManager")}</span>}</td>
                              {(canManageMembership || canManagePeople) && <td className="og-row-actions">
                                {fullMember && <div className="og-users-actions">
                                  {canManageMembership && <button type="button" className="ad-button"
                                    onClick={() => setAssigningMember({ member: fullMember })}>
                                    {t("organization.departments.editMemberDepartments")}
                                  </button>}
                                  {canManagePeople && <button type="button" className="ad-button"
                                    onClick={() => setEditingProfile(fullMember)}>
                                    {t("organization.departments.editProfile")}
                                  </button>}
                                </div>}
                              </td>}
                            </tr>;
                          })}</tbody>
                        </table></div>)}
                  </div>
                </>}
          </section>
        </div>)}

    {creatingParent !== undefined && <CreateDepartmentDialog
      parent={creatingParent}
      activeDepartments={activeDepartments}
      onClose={() => setCreatingParent(undefined)}
      onCreated={async (created) => { selectDepartment(created.id); await reloadAll(); }}
    />}

    {editing && <EditDepartmentDialog
      department={editing}
      onClose={() => setEditing(undefined)}
      onSaved={reloadAll}
    />}

    {moving && <MoveDepartmentDialog
      department={moving}
      activeDepartments={activeDepartments}
      onClose={() => setMoving(undefined)}
      onMoved={reloadAll}
    />}

    {archiving && <FormDialog
      title={t("organization.departments.archiveTitle", { name: archiving.name })}
      action={t("organization.departments.archive")}
      destructive
      onClose={() => setArchiving(undefined)}
      onSubmit={() => capability(departmentCapabilities.archive.id, { id: archiving.id, expectedVersion: archiving.version }).then(reloadAll)}>
      <p>{t("organization.departments.archiveLead")}</p>
    </FormDialog>}

    {editingHeads && <HeadsDialog
      title={t("organization.departments.headsTitle", { name: editingHeads.name })}
      lead={t("organization.departments.headsLead")}
      headIds={(editingHeads.heads ?? []).map(head => head.memberId)}
      members={members}
      onClose={() => setEditingHeads(undefined)}
      save={async headIds => {
        await capability(departmentCapabilities.update.id, { id: editingHeads.id, headIds, expectedVersion: editingHeads.version });
        await reloadAll();
      }}
    />}

    {assigningMember && <MemberDepartmentsDialog canReview={reader.administrator}
      members={members}
      activeDepartments={activeDepartments}
      initialMember={assigningMember.member}
      defaultPrimary={assigningMember.defaultPrimary}
      onClose={() => setAssigningMember(undefined)}
      onSaved={reloadAll}
    />}

    {editingProfile && <MemberProfileDialog
      member={editingProfile}
      members={members}
      onClose={() => setEditingProfile(undefined)}
      onSaved={reloadAll}
    />}

    {importingCsv && <ImportCsvDialog
      onClose={() => setImportingCsv(false)}
      onApplied={reloadAll}
    />}
  </>;
}

function CreateDepartmentDialog({ parent, activeDepartments, onClose, onCreated }: {
  parent: Department | null;
  activeDepartments: readonly Department[];
  onClose: () => void;
  onCreated: (department: Department) => Promise<void>;
}) {
  const t = useT();
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState<string>(parent?.id ?? "");
  const [code, setCode] = useState("");
  return <FormDialog
    title={parent ? t("organization.departments.addSubTitle", { name: parent.name }) : t("organization.departments.create")}
    action={t("organization.create")}
    disabled={!name.trim()}
    onClose={onClose}
    onSubmit={async () => {
      const created = await capability<Department>(departmentCapabilities.create.id, {
        name: name.trim(),
        parentId: parentId || null,
        ...(code.trim() ? { code: code.trim() } : {}),
      });
      await onCreated(created);
    }}>
    <label className="og-field">
      {t("organization.name")}
      <input value={name} onChange={(event) => setName(event.target.value)} autoFocus required/>
    </label>
    <label className="og-field">
      {t("organization.departments.parent")}
      <SelectControl value={parentId} onChange={(event) => setParentId(event.target.value)}>
        <option value="">{t("organization.departments.topLevel")}</option>
        {activeDepartments.map((entry) => <option key={entry.id} value={entry.id}>
          {entry.displayPath ?? `/${entry.name}`}
        </option>)}
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.departments.code")}
      <input value={code} onChange={(event) => setCode(event.target.value)} placeholder={t("organization.departments.codePlaceholder")}/>
    </label>
  </FormDialog>;
}

function EditDepartmentDialog({ department, onClose, onSaved }: {
  department: Department;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const t = useT();
  const [name, setName] = useState(department.name);
  const [code, setCode] = useState(department.code ?? "");
  const [sortOrder, setSortOrder] = useState(String(department.sortOrder));
  return <FormDialog
    title={t("organization.departments.editTitle", { name: department.name })}
    action={t("organization.save")}
    disabled={!name.trim()}
    onClose={onClose}
    onSubmit={async () => {
      const parsedOrder = Number.parseInt(sortOrder, 10);
      await capability(departmentCapabilities.update.id, {
        id: department.id,
        name: name.trim(),
        code: code.trim() || null,
        sortOrder: Number.isNaN(parsedOrder) ? department.sortOrder : parsedOrder,
        expectedVersion: department.version,
      });
      await onSaved();
    }}>
    <label className="og-field">
      {t("organization.name")}
      <input value={name} onChange={(event) => setName(event.target.value)} autoFocus required/>
    </label>
    <label className="og-field">
      {t("organization.departments.code")}
      <input value={code} onChange={(event) => setCode(event.target.value)} placeholder={t("organization.departments.codePlaceholder")}/>
    </label>
    <label className="og-field">
      {t("organization.departments.sortOrder")}
      <input type="number" value={sortOrder} onChange={(event) => setSortOrder(event.target.value)}/>
    </label>
  </FormDialog>;
}

function MoveDepartmentDialog({ department, activeDepartments, onClose, onMoved }: {
  department: Department;
  activeDepartments: readonly Department[];
  onClose: () => void;
  onMoved: () => Promise<void>;
}) {
  const t = useT();
  const [parentId, setParentId] = useState<string>(department.parentId ?? "");
  const destinations = activeDepartments.filter((entry) => !isDescendantPath(entry.path, department.path));
  return <FormDialog
    title={t("organization.departments.moveTitle", { name: department.name })}
    action={t("organization.departments.move")}
    onClose={onClose}
    onSubmit={async () => {
      await capability(departmentCapabilities.move.id, {
        id: department.id,
        parentId: parentId || null,
        expectedVersion: department.version,
      });
      await onMoved();
    }}>
    <p>{t("organization.departments.moveLead")}</p>
    <label className="og-field">
      {t("organization.departments.destinationParent")}
      <SelectControl value={parentId} onChange={(event) => setParentId(event.target.value)}>
        <option value="">{t("organization.departments.topLevel")}</option>
        {destinations.map((entry) => <option key={entry.id} value={entry.id}>
          {entry.displayPath ?? `/${entry.name}`}
        </option>)}
      </SelectControl>
    </label>
  </FormDialog>;
}

function MemberDepartmentsDialog({ canReview, members, activeDepartments, initialMember, defaultPrimary, onClose, onSaved }: {
  members: readonly Member[];
  activeDepartments: readonly Department[];
  initialMember?: Member;
  canReview: boolean;
  defaultPrimary?: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const t = useT();
  const activeMembers = members.filter((entry) => entry.state === "active" && entry.role !== "guest");
  const first = initialMember ?? activeMembers[0];
  const [userId, setUserId] = useState<string>(first?.userId ?? "");
  const chosenMember = members.find((entry) => entry.userId === userId);
  const [primaryId, setPrimaryId] = useState<string>(first?.primaryDepartmentId ?? defaultPrimary ?? "");
  const [secondaryIds, setSecondaryIds] = useState<string[]>(() => first?.secondaryDepartmentIds ?? []);

  const handleMemberChange = (nextUserId: string) => {
    setUserId(nextUserId);
    const next = members.find((entry) => entry.userId === nextUserId);
    setPrimaryId(next?.primaryDepartmentId ?? defaultPrimary ?? "");
    setSecondaryIds(next?.secondaryDepartmentIds ?? []);
  };

  const handlePrimaryChange = (nextPrimary: string) => {
    setPrimaryId(nextPrimary);
    if (!nextPrimary) setSecondaryIds([]);
    else setSecondaryIds((current) => current.filter((id) => id !== nextPrimary));
  };

  const toggleSecondary = (departmentId: string) => {
    setSecondaryIds((current) => current.includes(departmentId)
      ? current.filter((id) => id !== departmentId)
      : [...current, departmentId]);
  };

  return <FormDialog
    title={initialMember
      ? t("organization.departments.memberDepartmentsTitle", { name: initialMember.name })
      : t("organization.departments.assignMember")}
    action={t("organization.save")}
    disabled={!userId}
    onClose={onClose}
    onSubmit={async () => {
      await capability(departmentCapabilities.setMemberDepartments.id, {
        userId,
        primaryDepartmentId: primaryId || null,
        secondaryDepartmentIds: primaryId ? secondaryIds.filter((id) => id !== primaryId) : [],
      });
      await onSaved();
    }}>
    <p>{t("organization.departments.memberDepartmentsLead")}</p>
    {!initialMember && <label className="og-field">
      {t("organization.departments.member")}
      <SelectControl value={userId} onChange={(event) => handleMemberChange(event.target.value)}>
        {activeMembers.map((member) => <option key={member.userId} value={member.userId}>
          {member.name}{member.email ? ` (${member.email})` : ""}
        </option>)}
      </SelectControl>
    </label>}
    {chosenMember && <>
      <label className="og-field">
        {t("organization.departments.primaryDepartment")}
        <SelectControl value={primaryId} onChange={(event) => handlePrimaryChange(event.target.value)}>
          <option value="">{t("organization.departments.unassigned")}</option>
          {activeDepartments.map((entry) => <option key={entry.id} value={entry.id}>
            {entry.displayPath ?? `/${entry.name}`}
          </option>)}
        </SelectControl>
      </label>
      <fieldset className="og-dept-fieldset">
        <legend>{t("organization.departments.secondaryDepartments")}</legend>
        {!primaryId
          ? <p className="og-hint">{t("organization.departments.primaryRequiredForSecondary")}</p>
          : <div className="og-dept-checklist">
              {activeDepartments.filter((entry) => entry.id !== primaryId).map((entry) => <label key={entry.id} className="og-check">
                <input type="checkbox" checked={secondaryIds.includes(entry.id)} onChange={() => toggleSecondary(entry.id)}/>
                <span>{entry.displayPath ?? `/${entry.name}`}</span>
              </label>)}
            </div>}
      </fieldset>
      {canReview && <TransferPreview key={JSON.stringify([userId, primaryId, secondaryIds])} userId={userId}
        assignment={{ primaryDepartmentId: primaryId || null, secondaryDepartmentIds: primaryId ? secondaryIds : [] }}/>}
    </>}
  </FormDialog>;
}

function MemberProfileDialog({ member, members, onClose, onSaved }: {
  member: Member;
  members: readonly Member[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const t = useT();
  const [title, setTitle] = useState(member.title ?? "");
  const [managerId, setManagerId] = useState(member.managerId ?? "");
  const [employeeId, setEmployeeId] = useState(member.employeeId ?? "");
  const [costCenter, setCostCenter] = useState(member.costCenter ?? "");
  const candidates = members.filter((entry) =>
    entry.userId !== member.userId && ((entry.state === "active" && entry.role !== "guest") || entry.userId === member.managerId),
  );
  return <FormDialog
    title={t("organization.departments.profileTitle", { name: member.name })}
    action={t("organization.save")}
    onClose={onClose}
    onSubmit={async () => {
      await capability(departmentCapabilities.updateMemberProfile.id, {
        userId: member.userId,
        title: title.trim() || null,
        managerId: managerId || null,
        employeeId: employeeId.trim() || null,
        costCenter: costCenter.trim() || null,
      });
      await onSaved();
    }}>
    <label className="og-field">
      {t("organization.departments.memberTitle")}
      <input value={title} onChange={(event) => setTitle(event.target.value)} autoFocus/>
    </label>
    <label className="og-field">
      {t("organization.departments.manager")}
      <SelectControl value={managerId} onChange={(event) => setManagerId(event.target.value)}>
        <option value="">{t("organization.departments.noManager")}</option>
        {candidates.map((candidate) => <option key={candidate.userId} value={candidate.userId}>
          {candidate.name}{candidate.email ? ` (${candidate.email})` : ""}
        </option>)}
      </SelectControl>
    </label>
    <label className="og-field">
      {t("organization.departments.employeeId")}
      <input value={employeeId} onChange={(event) => setEmployeeId(event.target.value)}/>
    </label>
    <label className="og-field">
      {t("organization.departments.costCenter")}
      <input value={costCenter} onChange={(event) => setCostCenter(event.target.value)}/>
    </label>
  </FormDialog>;
}

function ImportCsvDialog({ onClose, onApplied }: { onClose: () => void; onApplied: () => Promise<void> }) {
  const t = useT();
  const refusal = useRefusal();
  const [csv, setCsv] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const [preview, setPreview] = useState<CsvDepartmentImportResult>();
  const [applied, setApplied] = useState<CsvDepartmentImportResult>();

  const runDryRun = async () => {
    if (!csv.trim()) return;
    setBusy(true);
    setFailure("");
    setApplied(undefined);
    try {
      const result = await capability<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, {
        csv,
        dryRun: true,
      });
      setPreview(result);
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setBusy(false);
    }
  };

  const applyImport = async () => {
    if (!csv.trim()) return;
    setBusy(true);
    setFailure("");
    try {
      const result = await capability<CsvDepartmentImportResult>(departmentCapabilities.importCsv.id, {
        csv,
        dryRun: false,
      });
      setApplied(result);
      setPreview(result);
      await onApplied();
    } catch (error) {
      setFailure(refusal(error));
    } finally {
      setBusy(false);
    }
  };

  const onFilePick = async (file: File | undefined) => {
    if (!file) return;
    setCsv(await file.text());
    setPreview(undefined);
    setApplied(undefined);
    setFailure("");
  };

  return <Modal className="file-dialog og-dialog og-csv-dialog" labelledBy="og-csv-title" onClose={onClose}>
    <div className="og-csv-body">
      <h2 id="og-csv-title">{t("organization.departments.importTitle")}</h2>
      <p>{t("organization.departments.importLead")}</p>
      <label className="og-field">
        {t("organization.departments.importFile")}
        <input type="file" accept=".csv,text/csv" onChange={(event) => void onFilePick(event.target.files?.[0])}/>
      </label>
      <label className="og-field">
        {t("organization.departments.importInput")}
        <textarea
          rows={6}
          value={csv}
          onChange={(event) => { setCsv(event.target.value); setPreview(undefined); setApplied(undefined); }}
          placeholder={t("organization.departments.importPlaceholder")}/>
      </label>
      {failure && <p className="error" role="alert">{failure}</p>}

      {preview && <div className="og-csv-preview" role="status">
        <p className="og-csv-summary">
          {applied
            ? t("organization.departments.importApplied", {
                created: applied.summary.departmentsCreated,
                updated: applied.summary.departmentsUpdated,
                moved: applied.summary.departmentsMoved,
                members: applied.summary.membersUpdated,
              })
            : t("organization.departments.importSummary", {
                created: preview.summary.departmentsCreated,
                updated: preview.summary.departmentsUpdated,
                moved: preview.summary.departmentsMoved,
                unchanged: preview.summary.departmentsUnchanged,
                members: preview.summary.membersUpdated,
                errors: preview.summary.errorCount,
                warnings: preview.summary.warningCount,
              })}
        </p>

        {preview.errors.length > 0 && <div className="og-csv-issues" role="alert">
          <strong>{t("organization.departments.importErrors")}</strong>
          <ul>{preview.errors.map((issue, idx) => <li key={idx}>{issue.message}</li>)}</ul>
        </div>}

        {preview.warnings.length > 0 && <div className="og-csv-warnings">
          <strong>{t("organization.departments.importWarnings")}</strong>
          <ul>{preview.warnings.map((issue, idx) => <li key={idx}>{issue.message}</li>)}</ul>
        </div>}

        {preview.departments.length > 0 && <div className="ad-scroll og-csv-table-wrap">
          <table className="ad-table og-table" aria-label={t("organization.departments.importChanges")}>
            <thead><tr><th>{t("organization.departments.membership")}</th><th>{t("organization.actions")}</th><th>{t("organization.departments.code")}</th></tr></thead>
            <tbody>{preview.departments.map((change, idx) => <tr key={idx}>
              <td><code>{change.displayPath}</code></td>
              <td><span className={`og-dept-badge${change.action === "create" ? " primary" : ""}`}>
                {t(`organization.departments.importAction.${change.action}`)}
              </span></td>
              <td>{change.code ?? "—"}</td>
            </tr>)}</tbody>
          </table>
        </div>}
      </div>}

      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("organization.cancel")}</button>
        <button type="button" className="text-button" disabled={busy || !csv.trim()} onClick={() => void runDryRun()}>
          {t("organization.departments.importDryRun")}
        </button>
        <button
          type="button"
          className="text-button"
          disabled={busy || !preview || preview.summary.errorCount > 0 || Boolean(applied)}
          onClick={() => void applyImport()}>
          {t("organization.departments.importApply")}
        </button>
      </div>
    </div>
  </Modal>;
}
