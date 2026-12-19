import { callCapability } from "@open-workspace/client-core/capabilities";
import { can, type WorkspaceFile } from "@open-workspace/client-core/model";
import { filePath } from "@open-workspace/client-core/shell";
import { adminPrivilegeIds } from "@open-workspace/core/admin-privileges";
import type { AdminMeResult } from "@open-workspace/core/admin-roles";
import type { ApprovalTemplateView } from "@open-workspace/core/approvals";
import { trashedIds } from "@open-workspace/core/files";
import type { GroupDetail } from "@open-workspace/core/groups";
import { conversationRoute } from "@open-workspace/core/navigation";
import type { ProjectRecord } from "@open-workspace/core/projects";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import type { SharedAgents } from "@open-workspace/core/service-account";

export const managementSources = ["requests", "agents", "groups", "chat", "calendar", "drive", "approvals", "flows", "projects", "admin"] as const;
export type ManagementSource = typeof managementSources[number];
export interface Duty {
  title: string;
  href: string;
  role: "owner" | "manager" | "maintainer" | "editor" | "review" | "handover" | "join" | "moderate";
  detail?: string;
  count?: number;
}
export interface Duties {
  rows: Duty[];
  attention?: Duty[];
  more?: string;
  admin?: string;
  managesAgents?: boolean;
}
export type ManagementData = Partial<Record<ManagementSource, Duties | null>>;

interface Room {
  id: string; kind: string; role: string; name: string; people: { id: string; name?: string }[];
  may: { manageRoles: { allowed: boolean } };
}
interface TeamCalendar {
  id: string; name: string; primary: boolean; access: string; kind?: string; organization: string; owner: { id: string };
}
interface Flow { id: string; name: string; owner: { id: string }; canEdit?: boolean }
const encode = encodeURIComponent;

export async function pendingAccess(signal: AbortSignal) {
  const requests = await callCapability<WorkspaceRequest[]>("workspace.request.list",
    { role: "decider", states: ["waiting"], limit: 200 }, { signal });
  const pending = requests.filter(request => request.kind === "access" && request.mayDecide);
  return { pending, limited: requests.length === 200 };
}

// Lists are read with the signed-in person's capabilities. Membership and broad visibility alone confer no duties.
export function managementReaders(me: string, files: WorkspaceFile[], signal: AbortSignal, untitled: string) {
  const capability = <T>(id: string, input = {}) => callCapability<T>(id, input, { signal });
  return {
    async requests() {
      const { pending, limited } = await pendingAccess(signal);
      return { rows: [], more: limited ? "#/requests" : undefined,
        attention: pending.map(request => ({
          title: request.resource?.name || request.asker.name, detail: request.resource?.name ? request.asker.name : undefined,
          role: "review", href: "#/requests/" + encode(request.id),
        })) };
    },
    async agents() {
      const { accounts } = await capability<SharedAgents>("identity.sharedagent.list");
      const rows: Duty[] = [];
      const attention: Duty[] = [];
      for (const agent of accounts) {
        const item = { title: agent.name, detail: agent.departmentName, href: "#/agents/shared/" + encode(agent.id) };
        if (!agent.responsible.active && agent.canManage) attention.push({ ...item, role: "handover" });
        if (agent.responsible.id === me) rows.push({ ...item, role: "owner" });
        else if (agent.state === "active" && agent.isMaintainer) {
          rows.push({ ...item, role: "maintainer" });
        }
      }
      return { rows, attention, managesAgents: accounts.some(agent => agent.canManage) };
    },
    async groups() {
      const groups = await capability<GroupDetail[]>("organization.group.browse", { filter: "my_groups" });
      const rows: Duty[] = [];
      const attention: Duty[] = [];
      for (const group of groups) {
        if (group.myRole !== "manager" && group.myRole !== "owner") continue;
        const href = "#/groups/" + encode(group.id);
        const title = group.name;
        rows.push({ title, href: href + "/settings", role: group.myRole, detail: group.email });
        if (group.pendingJoinRequestsCount) attention.push({ title, role: "join", href: href + "/members", count: group.pendingJoinRequestsCount });
        if (group.pendingModerationCount) attention.push({ title, role: "moderate", href: href + "/moderation", count: group.pendingModerationCount });
      }
      return { rows, attention };
    },
    async chat() {
      const rooms = await capability<Room[]>("chat.conversation.list");
      return { rows: rooms.filter(room => (room.kind === "group" || room.kind === "space") && room.role === "manager")
        .map(room => ({
          title: room.name || room.people.filter(person => person.id !== me).map(person => person.name).filter(Boolean).join(", ") || untitled,
          href: "#" + conversationRoute(room.id) + "?manage=members", role: room.may.manageRoles.allowed ? "owner" : "manager",
        })) };
    },
    async calendar() {
      const calendars = await capability<TeamCalendar[]>("calendar.calendar.list");
      return { rows: calendars.filter(item => !item.primary && item.access === "manage"
        && (item.kind === "team" || item.organization === "read" || item.owner.id !== me))
        .map(item => ({ title: item.name, href: "#/calendar?manage=" + encode(item.id), role: item.owner.id === me ? "owner" : "manager" })) };
    },
    async drive() {
      const trash = trashedIds(files);
      return { rows: files.filter(file => file.kind === "project" && file.driveId === file.id && !trash.has(file.id) && can(file, "canManageAccess"))
        .map(file => ({ title: file.name, href: filePath(file) + "?manage=members", role: "manager" })) };
    },
    async approvals() {
      const { templates } = await capability<{ templates: ApprovalTemplateView[] }>("approvals.template.list", { includeAll: true });
      return { rows: templates.filter(template => template.canEdit && template.status !== "archived")
        .map(template => ({ title: template.name, href: "#/approvals/templates?edit=" + encode(template.id), role: "manager" })) };
    },
    async flows() {
      const flows = await capability<Flow[]>("automation.flow.list", { format: "document" });
      return { rows: flows.filter(flow => flow.canEdit)
        .map(flow => ({ title: flow.name, href: "#/flows/f/" + encode(flow.id), role: flow.owner.id === me ? "owner" : "editor" })) };
    },
    async projects() {
      const { goals } = await capability<{ goals: ProjectRecord[] }>("projects.project.list", { state: "active", scope: "mine", limit: 200 });
      return { rows: goals.filter(goal => goal.canManage)
        .map(goal => ({ title: goal.title, href: "#/projects/p/" + encode(goal.id), role: goal.ownerId === me ? "owner" : "manager" })),
        more: goals.length === 200 ? "#/projects" : undefined };
    },
    async admin() {
      const access = await capability<AdminMeResult>("admin.me");
      if (!access.hasAnyAdminAccess) return { rows: [] };
      const mayAssign = access.isUnrestrictedAdmin || access.privileges.some(id => id === adminPrivilegeIds.adminRolesManage || id === adminPrivilegeIds.adminScopesManage);
      const admin = mayAssign ? "#/admin/p/console.roles/person/" + encode(me) : "#/admin";
      return { admin, rows: [] };
    },
  } satisfies Record<ManagementSource, () => Promise<Duties>>;
}
