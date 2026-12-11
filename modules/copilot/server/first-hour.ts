import type { EventEnvelope } from "@open-workspace/core/event";
import type { Events } from "@open-workspace/server-core/events";
import type { TaskRun } from "@open-workspace/server-core/tasks";

export const firstDayNoteTexts = {
  "en-US": {
    star: (name: string) => `Star “${name}”`,
    starReason: "You just uploaded this file. A star keeps it in your Starred list.",
    name: "My first day with my Workspace Agent", title: "Save “My first day with my Workspace Agent” in My Drive",
    why: "You turned on proactive help. Keep a private note of where to review your agent’s work.",
    text: "You turned on proactive help in this workspace. Open Agent to see proposals and approve or decline them. Open My agents to review the activity and undo a supported action.",
  },
  "zh-CN": {
    star: (name: string) => `将《${name}》加入星标`,
    starReason: "你刚上传了这份文件。加星标后，可以在「已加星标」中快速找到它。",
    name: "我和工作区智能体的第一天", title: "将《我和工作区智能体的第一天》保存到我的云端硬盘",
    why: "你已开启主动协助。可以用一份私人笔记记下在哪里查看智能体的工作。",
    text: "你已在此工作区开启主动协助。打开智能体即可查看建议，并决定批准或拒绝。打开我的智能体可查看活动记录，或撤销支持撤销的操作。",
  },
} as const;

export function personalUpload(event: EventEnvelope): boolean {
  const data = event.data as { id?: string; kind?: string; personalUpload?: boolean } | null;
  return event.module === "files" && event.actorkind === "person" && !!event.subject && data?.id === event.subject && data.kind === "upload" && data.personalUpload === true;
}

export function withinFirstHour(createdAt: number, happened: number, current: number) {
  return happened >= createdAt && happened <= current && current < createdAt + 60 * 60_000;
}

/** A request and its creation event commit together. Recover that exact request if the worker died before it could save its id. */
export async function issuedFirstHourRequest(run: TaskRun, capability: string, events?: Events): Promise<string | undefined> {
  const checkpoint = run.checkpoint as { request?: string } | undefined;
  if (checkpoint?.request || run.task.attempts <= 1 || !events) return checkpoint?.request;
  let before: string | undefined;
  for (;;) {
    const page = await events.list({ workspace: run.context.workspace, type: "workspace.request.created", before, limit: 100 });
    for (const event of page) {
      const data = event.data as { task?: string; capability?: string };
      if (data.task === run.task.id && event.actorid === run.context.actor.id && data.capability === capability) return event.subject;
      if (Date.parse(event.time) < run.task.createdAt) return;
    }
    if (page.length < 100) return;
    before = page[page.length - 1].id;
  }
}
