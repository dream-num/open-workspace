import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { ChatPrivateInbox } from "@open-workspace/server-core/chat-targets";
import { OUTSIDE_QUEUE } from "@open-workspace/server-core/subscriptions";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import type { StoredInstallation } from "./chat-platform-repository.ts";
import type { ChatPlatformSender } from "./chat-platform-sender.ts";

const kind = "identity.privatechannel.refresh";
const pageSize = 8;
interface Page { installation: string; revision: number; after: string }

/** Some providers report recalls but publish no human edit event. Read only previously paired and still authorized IDs. */
export function privateRevisionWorker(chat: ChatPlatformServices, tasks: Tasks, sender: ChatPlatformSender, inbox: () => ChatPrivateInbox | undefined) {
  const readApi = (row: StoredInstallation) => {
    const connector = chat.platforms.get(row.platform)?.conversations;
    return connector?.privateEvents?.current ?? connector?.pairedText?.current;
  };
  const schedule = (as: ExecutionContext, page: Page, key: string, at: number) =>
    tasks.enqueue(kind, page, { workspace: as.workspace, actor: SYSTEM_ACTOR, channel: "automation", scopes: [], requestId: as.requestId },
      { idempotencyKey: [kind, page.installation, page.revision, key].join("/"), priority: "batch", runAfter: at });

  tasks.define({ kind, queue: OUTSIDE_QUEUE, description: "Refresh retained paired messages through the original chat installation.",
    async run(page: Page, { context, task }) {
      const row = await chat.repository.installation(context.workspace, page.installation);
      const api = row && readApi(row), receiver = inbox();
      if (!row || !api || !receiver?.mayRefresh || row.state !== "active" || !row.privateChannelMessages || row.updatedAt !== page.revision) return {};
      const source = chat.platforms.get(row.platform)?.conversations?.privateEvents?.current;
      const ids = await chat.repository.retainedPrivatePosts(row.id, page.after, pageSize);
      let after = page.after, delay = ids.length === pageSize ? 30_000 : 300_000;
      for (const id of ids) {
        const delivery = await chat.repository.delivery(row.id, id), original = delivery?.privateMessage;
        if (original && !original.message.change && (source || original.message.message === id) && original.installationRevision === row.updatedAt &&
            original.message.speaker.platform === row.platform && original.message.installation === row.installation) {
          const address = { installation: row.id, conversation: original.message.conversation };
          const outside = original.message.message;
          const native = await chat.repository.pairByOutside(row.id, address.conversation, original.rule, outside);
          if (native) {
            const authorize = async () => {
              if (!await receiver.mayRefresh!(context.workspace, address, original, original.message, native))
                throw new WorkspaceError("forbidden", "The original private message can no longer be refreshed.");
            };
            try {
              const result = await sender.ask(row, api.get(outside, address.conversation), answer => api.read(answer, original.message), authorize,
                source ? "privateChannel" : undefined);
              if ("failed" in result && result.failed === "rate_limited") { delay = Math.max(delay, 60_000); break; }
              if (!("failed" in result || "kind" in result) && result.change) {
                const connector = chat.platforms.get(row.platform)!.conversations!;
                await receiver.receive(context.workspace, address, { ...original, platform: row.platform, platformName: connector.name }, result.change, native);
              }
            } catch (error) {
              if (error instanceof RetryLater) { delay = Math.max(delay, error.afterMs); break; }
              if (!isWorkspaceError(error) || !["forbidden", "unavailable", "precondition_failed", "not_found"].includes(error.code)) throw error;
            }
          }
        }
        after = id;
      }
      if (ids.length < pageSize && (!ids.length || after === ids.at(-1))) after = "";
      await schedule(context, { ...page, after }, task.id, chat.now() + delay);
      return {};
    },
  });
  return async (as: ExecutionContext, row: StoredInstallation) => {
    if (row.privateChannelMessages && readApi(row)) await schedule(as, { installation: row.id, revision: row.updatedAt, after: "" }, "first", chat.now());
  };
}
