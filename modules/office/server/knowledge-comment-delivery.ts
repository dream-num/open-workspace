import { createHash } from "node:crypto";
import type { CustomData } from "@univerjs-pro/collaboration-service";
import type { UniverCommentService } from "@univerjs-pro/collaboration-comment-service";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { Events } from "@open-workspace/server-core/events";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { officeCanonicalPassages } from "./knowledge-canonical.ts";
import { officeEvents } from "./tools/events.ts";

interface Intent {
  file: string;
  before?: string;
  actor: Pick<ExecutionContext, "workspace" | "actor" | "channel" | "requestId" | "correlationId" | "causationId">;
}
const type = officeEvents.commentsChanged.type;
const kind = "office.comment.reconcile";

/** A thread edit changes the SDK comment store without bumping the main unit revision. */
export function registerCommentDelivery(comments: UniverCommentService, source: ReturnType<typeof officeCanonicalPassages>, events: Events, tasks: Tasks) {
  async function reconcile({ file, before, actor }: Intent, taskId: string) {
    const revision = (await source.revisions(actor.workspace, [file])).get(file);
    if (!revision || revision.split(":")[1] === before) return false;
    // Reopening restores an earlier revision, possibly written by another person. Only retries of this write share an event.
    const id = createHash("sha256").update(JSON.stringify([type, actor.workspace, file, taskId])).digest("hex");
    await events.publish({ ...actor, scopes: [] }, type, { id: file, revision }, { subject: file, id });
    return true;
  }
  tasks.define({
    kind, queue: "events", maxAttempts: 100, description: "Invalidates search when a committed main-document comment changes.",
    async run(intent: Intent, { task }) {
      if (!await reconcile(intent, task.id) && Date.now() - task.createdAt < 24 * 60 * 60_000) {
        throw new RetryLater("Waiting for the Office comment transaction.", 15 * 60_000);
      }
    },
  });
  const observe = async (ctx: { customData: CustomData; request: { unitID: string; threadID: string } }, next: () => Promise<void>) => {
    const caller = ctx.customData.context as ExecutionContext | undefined;
    if (!caller || !events.definition(type)) return next();
    const { workspace, actor, channel, requestId, correlationId, causationId } = caller;
    const file = ctx.request.unitID;
    const version = await source.threadRevision(workspace, file, ctx.request.threadID);
    if (!version) return next();
    const intent: Intent = { file, before: version.split(":")[1], actor: { workspace, actor, channel, requestId, correlationId, causationId } };
    const task = await tasks.enqueue(kind, intent, { workspace, actor: SYSTEM_ACTOR, channel: "automation", scopes: [], requestId },
      { priority: "batch", runAfter: Date.now() + 2_000 });
    await next();
    // The durable attempt remains runnable if the process exits after the SDK commit or before publishing.
    await reconcile(intent, task.id);
    await tasks.cancel(task.id);
  };
  comments.use("replyComment", observe);
  comments.use("editComment", observe);
  comments.use("deleteComment", observe);
  comments.use("setThreadSolved", observe);
}
