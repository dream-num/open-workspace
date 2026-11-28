import type { EventEnvelope } from "@open-workspace/core/event";
import type { Events } from "@open-workspace/server-core/events";
import type { TaskRun } from "@open-workspace/server-core/tasks";

export function personalUpload(event: EventEnvelope): boolean {
  const data = event.data as { id?: string; kind?: string; personalUpload?: boolean } | null;
  return event.module === "files" && event.actorkind === "person" && !!event.subject && data?.id === event.subject && data.kind === "upload" && data.personalUpload === true;
}

export function withinFirstHour(createdAt: number, happened: number, current: number) {
  return happened >= createdAt && happened <= current && current < createdAt + 60 * 60_000;
}

/** A request and its creation event commit together. Recover that exact request if the worker died before it could save its id. */
export async function issuedUploadRequest(run: TaskRun, events?: Events): Promise<string | undefined> {
  const checkpoint = run.checkpoint as { request?: string } | undefined;
  if (checkpoint?.request || run.task.attempts <= 1 || !events) return checkpoint?.request;
  let before: string | undefined;
  for (;;) {
    const page = await events.list({ workspace: run.context.workspace, type: "workspace.request.created", before, limit: 100 });
    for (const event of page) {
      const data = event.data as { task?: string; capability?: string };
      if (data.task === run.task.id && event.actorid === run.context.actor.id && data.capability === "drive.file.update") return event.subject;
      if (Date.parse(event.time) < run.task.createdAt) return;
    }
    if (page.length < 100) return;
    before = page[page.length - 1].id;
  }
}
