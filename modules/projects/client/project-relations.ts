import { callCapability } from "@open-workspace/client-core/capabilities";
import { documentRoute } from "@open-workspace/core/navigation";
import { anchorQuoteOf, passageAnchorHref } from "@open-workspace/core/anchors";
import { APPROVAL_REQUEST_RESOURCE, type ApprovalRequestDetail } from "@open-workspace/core/approvals";
import type { GoalBinding, ProjectRecord } from "@open-workspace/core/projects";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { nativePin } from "./material-source";
import { projectRows, type Source } from "./project-sources";

export type Category = "target" | "milestone" | "person" | "file" | "approval" | "task" | "event" | "chat" | "link" | "flow" | "booking";
export type RelationKind = "assigned" | "books" | "participates" | "attached" | "derived" | "includes" | "precedes" | "discussed" | "requested" | "mentions";
export interface Connection { from: string; to: string; kind: RelationKind; evidence: string; project: string; quote?: string }
export interface Path {
  key: string;
  category: Category;
  personId?: string;
  project: ProjectRecord;
  title: string;
  added: string;
  href: string;
  version?: string;
  note?: string;
  start?: number;
  end?: number;
  occurrence?: string;
  role?: ProjectRecord["participants"][number]["role"];
  status?: ApprovalRequestDetail["status"];
}
export const projectUrl = (id: string) => "#/projects/p/" + encodeURIComponent(id);
const categories: Record<Source, Category> = {
  meeting: "chat", conversation: "chat", event: "event", calendar: "event", task: "task",
  dependency: "link", reference: "link", flow: "flow",
};

function material(binding: GoalBinding) {
  const id = binding.resource.id;
  if (!binding.title) return;
  const pin = nativePin(binding);
  const number = pin ?? binding.pinnedRevision;
  const version = number === undefined ? undefined : String(number);
  const href = pin ? "#" + documentRoute(id) + "?viewSnapshot=1&nativeRevision=" + pin
    : version ? projectUrl(binding.projectId) + "?material=" + encodeURIComponent(binding.id) : "#" + documentRoute(id);
  return { title: binding.title, version, href };
}

/** A path always ends in an authorized source, never a cached title or a match on display text. */
export async function projectPaths(project: ProjectRecord, signal: AbortSignal) {
  const paths: Path[] = [];
  const edges: Connection[] = [];
  const key = (type: string, id: string) => JSON.stringify([type, id]);
  const task = (id: string) => key("todos.item", id);
  const person = (id: string) => key("person", id);
  const add = (from: string, to: string, kind: RelationKind, evidence: string, quote?: string) => {
    if (from !== to) edges.push({ from, to, kind, evidence, project: project.id, quote });
  };
  const progress = projectUrl(project.id) + "?section=progress";
  const objective = key("target", project.id);
  if (project.plan?.objective) {
    paths.push({ project, key: objective, title: project.plan.objective, category: "target", href: progress,
      added: project.updatedAt, note: project.plan.criteria });
  }
  for (const mark of project.plan?.milestones ?? []) {
    const ref = JSON.stringify(["milestone", project.id, mark.id]);
    paths.push({ project, key: ref, title: mark.title, category: "milestone", href: progress, added: project.updatedAt, note: mark.date });
    if (project.plan?.objective) add(objective, ref, "includes", progress);
    for (const id of mark.taskIds) add(ref, task(id), "includes", progress);
  }
  for (const link of project.plan?.discussions ?? []) add(task(link.taskId), key(link.type, link.id), "discussed", progress);
  for (const edge of project.plan?.dependencies ?? []) add(task(edge.before), task(edge.after), "precedes", progress);
  let incomplete = false;
  const rows = await projectRows(project, (Object.keys(categories) as Source[]).filter(kind => kind !== "task"), 0, signal);
  for (const row of rows) {
    const item = row.item;
    if (!item) { incomplete = true; continue; }
    const ref = key(row.binding.resource.type, item.id);
    for (const user of item.space?.people ?? []) add(person(user.id), ref, "participates", item.href);
    for (const user of item.attendees ?? []) add(person(user.id), ref, "participates", item.href);
    for (const file of item.attachments ?? []) add(ref, key(file.type, file.id), "attached", item.href);
    paths.push({ project, key: ref, added: row.binding.addedAt,
      title: item.title, category: categories[row.kind], href: item.href, note: item.notes, start: item.start, end: item.end });
  }
  // A series and a linked calendar may lead to the very same occurrence. Count it only once.
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "calendar" && row.kind !== "event") continue;
    for (const event of row.occurrences ?? (row.item ? [row.item] : [])) {
      if (event.start === undefined || event.end === undefined || event.end <= event.start) continue;
      for (const resource of event.resources ?? []) {
        if (resource.status !== "accepted" || !resource.id) continue;
        const occurrence = JSON.stringify([resource.id, event.id, Math.floor(event.start / 1000)]);
        add(key(row.binding.resource.type, row.binding.resource.id), key("booking", resource.id), "books", event.href);
        if (seen.has(occurrence)) continue;
        seen.add(occurrence);
        paths.push({ project, category: "booking", key: JSON.stringify(["booking", resource.id]),
          title: resource.name, note: event.title, added: row.binding.addedAt, href: event.href,
          start: event.start, end: event.end, occurrence });
      }
    }
  }
  for (const binding of project.bindings) {
    if (signal.aborted) break;
    const { resource: { type, id }, communication } = binding;
    const common = { project, key: JSON.stringify([type, id]), added: binding.addedAt };
    if (communication) {
      const href = passageAnchorHref(communication.resource, communication.anchor, communication.revision ? { revision: communication.revision } : undefined);
      const excerpt = anchorQuoteOf(communication.anchor)?.exact;
      const ref = JSON.stringify(communication);
      if (href && communication.anchor.kind === "message") add(key("chat.conversation", communication.anchor.conversation), ref, "includes", href);
      if (href && communication.resource.type === FILE_RESOURCE) add(key(FILE_RESOURCE, communication.resource.id), ref, "includes", href);
      if (href && (excerpt || binding.title)) paths.push({ ...common, key: JSON.stringify(communication),
        category: "chat", title: binding.title || excerpt!, note: excerpt, href });
    } else if (type === "todos.item") {
      if (!binding.title) { incomplete = true; continue; }
      const href = "#/tasks/item/" + encodeURIComponent(id);
      const schedule = binding.taskSchedule;
      if (schedule?.assignee) add(person(schedule.assignee.id), common.key, "assigned", href);
      if (schedule?.source) add(key(schedule.source.type, schedule.source.id), common.key, "derived", href);
      paths.push({ ...common, category: "task", title: binding.title, href });
    } else if (type === APPROVAL_REQUEST_RESOURCE) {
      const request = await callCapability<ApprovalRequestDetail>("approvals.request.get", { id }, { signal }).catch(() => undefined);
      if (!request) { incomplete = true; continue; }
      const href = "#/approvals/" + encodeURIComponent(id);
      add(person(request.requesterId), common.key, "requested", href);
      for (const attachment of request.attachments ?? []) add(common.key, key(FILE_RESOURCE, attachment.fileId), "attached", href);
      paths.push({ ...common, category: "approval", title: request.title, status: request.status, href: "#/approvals/" + encodeURIComponent(id) });
    } else if (type === FILE_RESOURCE || type === "file") {
      const file = material(binding);
      if (!file) { incomplete = true; continue; }
      paths.push({ ...common, key: JSON.stringify([FILE_RESOURCE, id]), category: "file", ...file });
    }
  }
  for (const person of project.participants) {
    const title = person.name || person.email;
    if (title) paths.push({ project, key: JSON.stringify(["person", person.userId]), title, added: person.addedAt,
      category: "person", personId: person.userId, href: projectUrl(project.id) + "?section=people", role: person.role, note: person.responsibility });
  }
  // Look only for whole, unambiguous object titles in readable excerpts.
  // Index prefixes to avoid comparing every quote with every project node.
  const titles = new Map<string, Path | null>();
  for (const path of paths) {
    if (path.category !== "file" && path.category !== "task" || path.title.length < 4) continue;
    const previous = titles.get(path.title);
    titles.set(path.title, previous === undefined || previous?.key === path.key ? path : null);
  }
  const prefixes = new Map<string, Path[]>();
  for (const path of titles.values()) {
    if (!path) continue;
    const prefix = path.title.slice(0, 4);
    const candidates = prefixes.get(prefix) ?? [];
    candidates.push(path);
    prefixes.set(prefix, candidates);
  }
  for (const path of paths) {
    if (path.category !== "chat" || !path.note || !prefixes.size) continue;
    const text = path.note;
    for (let i = 0; i <= text.length - 4; i++) {
      for (const candidate of prefixes.get(text.slice(i, i + 4)) ?? []) {
        if (text.startsWith(candidate.title, i)) add(path.key, candidate.key, "mentions", path.href, text);
      }
    }
  }
  // No link crosses the visibility boundary, even during comparison.
  const keys = new Set(paths.map(row => row.key));
  const distinct = new Map<string, Connection>();
  for (const edge of edges) {
    if (keys.has(edge.from) && keys.has(edge.to)) distinct.set(JSON.stringify([edge.from, edge.to, edge.kind]), edge);
  }
  return { paths, incomplete, edges: [...distinct.values()] };
}

export function relations(paths: Path[], category: Category | "", since: number, common: boolean) {
  const groups = new Map<string, Path[]>();
  for (const path of paths) {
    if (category && path.category !== category || Date.parse(path.added) < since) continue;
    const rows = groups.get(path.key) ?? [];
    rows.push(path);
    groups.set(path.key, rows);
  }
  return [...groups.values()].map(rows => ({
    item: rows[0], rows, shared: new Set(rows.map(row => row.project.id)).size > 1,
    different: new Set(rows.map(row => row.version)).size > 1,
  })).filter(group => !common || group.shared).sort((a, b) => Number(b.shared) - Number(a.shared));
}
