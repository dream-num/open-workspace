import type { MeetingSummary } from "@open-workspace/core/call-artifacts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";

type Registry = Pick<CapabilityRegistry, "execute" | "definitions">;
export interface ReportPeriod { week: string; from: string; to: string }
interface Todo { title: string; owner: { id: string }; assignedTo?: { id: string }; state: string; completedAt?: string }
interface File { name: string; mine: boolean; kind: string; modifiedAt: number; firstDaySample?: boolean }
interface Occurrence { title: string; calendar: string; invited?: true; hidden?: true; response?: string }

/** Only the employee's events identify candidates. Each message or decision is read with current permissions. */
async function readRecent<T>(events: Events | undefined, context: ExecutionContext, type: string, period: ReportPeriod,
  read: (data: Record<string, string>) => Promise<T[]>) {
  const results: T[] = [];
  if (!events) return results;
  let before: string | undefined;
  do {
    const page = await events.list({ workspace: context.workspace, type, before, limit: 100 });
    for (const event of page) {
      if (event.time < period.from) return results;
      if (event.time > period.to || event.actorkind !== "person" || event.actorid !== context.actor.id) continue;
      try { results.push(...await read(event.data as Record<string, string>)); }
      catch (error) {
        if (!isWorkspaceError(error) || !["forbidden", "not_found", "not_enabled"].includes(error.code)) throw error;
      }
    }
    before = page.length === 100 ? page.at(-1)?.id : undefined;
  } while (before);
  return results;
}

/** Report the source's own labels. Activity on a readable colleague's task, calendar or file is not personal work. */
export async function weeklyReport(registry: Registry, events: Events | undefined, context: ExecutionContext, period: ReportPeriod) {
  const available = new Set(registry.definitions().map(entry => entry.id));
  const read = <T>(id: string, input: unknown) => registry.execute(id, input, context) as Promise<T>;
  const me = context.actor.id;
  const zh = context.localization?.uiLocale === "zh-CN";
  const sections: [string, string[]][] = [];
  if (available.has("todos.item.list")) {
    const { items } = await read<{ items: Todo[] }>("todos.item.list", {});
    const mine = items.filter(item => (item.assignedTo ?? item.owner).id === me);
    sections.push([zh ? "本周已完成" : "Completed this week", mine.filter(item => item.state === "done" && item.completedAt && item.completedAt >= period.from && item.completedAt <= period.to).map(item => item.title)],
      [zh ? "进行中" : "Open tasks", mine.filter(item => item.state === "open").map(item => item.title)]);
  }
  if (available.has("drive.file.list")) {
    const files = await read<File[]>("drive.file.list", {});
    sections.push([zh ? "本周有更新的个人文档" : "My documents updated this week", files.filter(file => file.mine && !file.firstDaySample && ["doc", "smartdoc", "sheet", "slide", "base", "board"].includes(file.kind)
      && file.modifiedAt >= Date.parse(period.from) && file.modifiedAt <= Date.parse(period.to)).map(file => file.name)]);
  }
  if (available.has("calendar.event.list") && available.has("calendar.calendar.list")) {
    const calendars = await read<{ id: string; owner: { id: string } }[]>("calendar.calendar.list", {});
    const own = new Set(calendars.filter(calendar => calendar.owner.id === me).map(calendar => calendar.id));
    const { occurrences } = await read<{ occurrences: Occurrence[] }>("calendar.event.list", { from: period.from, to: period.to });
    sections.push([zh ? "我的日历安排" : "On my calendar", occurrences.filter(event => !event.hidden && event.response !== "declined" && (event.invited || own.has(event.calendar))).map(event => event.title)]);
  }
  if (available.has("minutes.summary.get")) {
    const decisions = await readRecent(events, context, "minutes.summary.ready", period, async ({ summary }) => {
      const current = await read<MeetingSummary>("minutes.summary.get", { summary });
      return current.state === "ready" && current.you?.export ? current.structuredResult.filter(item => item.kind === "decision").map(item => item.text) : [];
    });
    sections.push([zh ? "会议决定" : "Meeting decisions", decisions]);
  }
  if (available.has("chat.message.get")) {
    const replies = await readRecent(events, context, "chat.message.created", period, async ({ conversation, message, sender, thread }) => {
      if (!thread || sender !== me) return [];
      const current = await read<{ removed?: boolean; sender: { id: string }; thread?: string; text: string }>("chat.message.get", { conversation, message });
      return current.sender.id === me && current.thread && !current.removed && current.text ? [current.text] : [];
    });
    sections.push([zh ? "我回复的讨论" : "My thread replies", replies]);
  }
  const name = (zh ? "个人周报 · " : "Weekly report · ") + period.week;
  const text = sections.flatMap(([title, lines]) => {
    const bullets = [...new Set(lines)].map(line => "• " + line.replace(/\s+/g, " ").trim());
    return ["# " + title, ...(bullets.length ? bullets : [zh ? "无" : "None"]), ""];
  }).join("\n");
  return { kind: "doc", name, text: text || (zh ? "本周无可用工作记录。" : "No work sources were available for this week.") };
}
