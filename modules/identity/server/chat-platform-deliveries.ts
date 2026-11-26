import { platformMentionReply } from "@open-workspace/core/chat-platform-grants";
import { platformAgentRunTask } from "@open-workspace/core/chat-platform-runs";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { GrantItem } from "@open-workspace/core/grant";
import { finished } from "@open-workspace/core/task";
import type { GrantStore } from "@open-workspace/server-core/capabilities";
import { fingerprintOf } from "@open-workspace/server-core/idempotency";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type { PlatformGrantRepository } from "./chat-platform-grants-repository.ts";
import type { ChatPlatformRepository } from "./chat-platform-repository.ts";

export const platformRunId = (local: string, delivery: string) => fingerprintOf(platformAgentRunTask, [local, delivery]);

// AP2 matches an item to a target or one of its parents. Only this item's deliveries sit under this parent.
export const replyItemParent = (item: string) => "reply-item:" + item;

export function platformReplyGrants(store: GrantStore, installations: ChatPlatformRepository | undefined): GrantStore {
  return { ...store, async items(context, at, operation, receipt) {
    // The receipt scope is passed on whole: without it a single use is never found again by the task it admitted.
    const items = await store.items(context, at, operation, receipt);
    const isReply = (item: GrantItem) => item.resource.kind === platformMentionReply.resource && item.acts.includes(platformMentionReply.act);
    const client = context.delegation?.client;
    if (!client || !items.some(isReply) || !await installations?.installation(context.workspace, client)) return items;
    return items.flatMap(item => {
      if (!isReply(item)) return [item];
      const reply = { ...item, acts: [platformMentionReply.act], resource: { kind: item.resource.kind, id: replyItemParent(item.id) } };
      const other = item.acts.filter(act => act !== platformMentionReply.act);
      return other.length ? [reply, { ...item, acts: other }] : [reply];
    });
  } };
}

export function holdsReply(item: GrantItem & { receiptTask?: string }, installation: string, now: number, root?: string) {
  return item.resource.kind === platformMentionReply.resource && item.resource.id === installation && item.acts.includes(platformMentionReply.act)
    && !item.confirm && !item.audience && (item.expiresAt === undefined || item.expiresAt > now)
    && (item.revokedAt === undefined || (root !== undefined && item.receiptTask === root));
}

export async function replyDestination(store: ChatPlatformRepository, grants: PlatformGrantRepository, as: ExecutionContext, local: string, delivery: string) {
  if (as.actor.kind !== "person" || as.delegation?.client !== local) return;
  const row = await store.installation(as.workspace, local);
  if (row?.state !== "active") return;
  const receipt = await store.delivery(local, delivery);
  const mention = receipt?.mention;
  if (receipt?.state !== "handed" || receipt.outcome !== "mention" || !mention || mention.deliveryId !== delivery ||
    mention.installation !== row.installation || mention.speaker.platform !== row.platform) return;
  const item = await grants.deliveryItem(local, delivery);
  if (item?.grant !== as.delegation.grant) return;
  const link = await grants.linkedGrant(as.workspace, mention.speaker, local);
  if (link?.grant === as.delegation.grant && link.account === as.actor.id) return { row, mention, item };
}

export async function requireLiveReply(store: ChatPlatformRepository, grants: PlatformGrantRepository, tasks: Tasks,
  as: ExecutionContext, local: string, delivery: string, now: number, agentOutput = false) {
  const destination = await replyDestination(store, grants, as, local, delivery);
  const root = platformRunId(local, delivery);
  const task = destination && await tasks.get(root);
  if (!destination || task?.kind !== platformAgentRunTask || task.workspace !== as.workspace || task.actor.id !== as.actor.id ||
    finished(task.state) || task.cancelRequested ||
    !holdsReply(destination.item, local, now, agentOutput ? root : undefined)) {
    throw new WorkspaceError("forbidden", "This delivery no longer has a live task and reply item.");
  }
  return destination;
}
