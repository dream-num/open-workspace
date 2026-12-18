import type { Formatters } from "@open-workspace/intl/format";
import { workDates, type Activity, type Category, type WorkWindow } from "./activity.ts";
import type { Results, Row } from "./sources";

type Translate = (id: string, values?: { count: number }) => string;

export function approvalCount(count: number, hasMore?: boolean, formats?: Pick<Formatters, "number">) {
  return (formats?.number(count) ?? String(count)) + (hasMore ? "+" : "");
}

/** Only confirmed final states belong in the results section. Activity remains supporting evidence. */
export function reportDraft(kind: string, summary: { window: WorkWindow; recent: Activity[] }, data: Results,
  incomplete: Category[], t: Translate, formats?: Pick<Formatters, "number" | "plainDate">) {
  const { days, start, end } = summary.window;
  const dates = workDates(days[0].date, days[days.length - 1].date, formats);
  const sections = [t(`workbench.report.${kind}`) + " · " + dates, t("workbench.instructions")];
  const projects = data.projects?.projects ?? [];
  const newest = days.slice().reverse();
  const inPeriod = (at: number | undefined): at is number => at !== undefined && at >= start && at < end;
  const line = (row: Row) => {
    const project = projects.find(item => row.resource && item.resources.includes(row.resource));
    const at = row.at;
    const date = inPeriod(at) ? newest.find(day => day.start <= at)?.date : undefined;
    const label = date && (formats?.plainDate(date) ?? date);
    return [label, project?.title, row.title, row.href, project?.href].filter(Boolean).join(" · ");
  };
  function include(title: string, rows: Row[], count?: string) {
    if (!rows.length) return;
    sections.push(count ? t(title) + " · " + count : t(title), ...rows.slice(0, 8).map(line));
    if (count && data.approved?.truncated) sections.push(t("workbench.report.limited", { count: 8 }));
    else if (rows.length > 8) sections.push(t("workbench.omitted", { count: rows.length - 8 }));
  }

  const approved = (data.approved?.rows ?? []).filter(row => inPeriod(row.at));
  const completed: Row[] = [];
  const files: Row[] = [];
  const seen = new Set<string>();
  const materials = new Set(projects.flatMap(project => project.deliverables));
  for (const item of summary.recent) {
    if (!item.resource || seen.has(item.resource)) continue;
    if (item.action === "completed") {
      const task = data.tasks?.lookup?.get(item.resource.slice("todos.item/".length));
      // A completion event alone could represent work that was later reopened.
      if (task && inPeriod(task.completedAt)) completed.push({ ...task, at: task.completedAt });
    } else if (item.kind === "drive" && materials.has(item.resource)) {
      files.push(item);
    }
    seen.add(item.resource);
  }

  include("workbench.report.approved", approved, approvalCount(approved.length, data.approved?.truncated, formats));
  include("workbench.report.completed", completed);
  if (!approved.length && !completed.length) sections.push(t("workbench.report.unconfirmed"));
  include("workbench.report.files", files);
  include("workbench.report.pendingNow", [...(data.tasks?.rows ?? []), ...(data.approvals?.rows ?? []), ...(data.sent?.rows ?? [])]);
  if (incomplete.length) sections.push(t("workbench.incomplete") + " · " + incomplete.map(id => t(`workbench.feed.${id}`)).join(" · "));
  return sections.join("\n");
}
