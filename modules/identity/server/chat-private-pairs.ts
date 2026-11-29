import { chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Events } from "@open-workspace/server-core/events";
import { privateParentKey, type ChatPlatformRepository, type PlatformMessagePair } from "./chat-platform-repository.ts";

/** Wake only retained deliveries addressed to this root in this installation and rule. */
export async function recordPrivatePair(store: ChatPlatformRepository, events: Events, context: ExecutionContext,
  pair: PlatformMessagePair, root: boolean) {
  await store.atomically(async tx => {
    const { installation, conversation, rule, outside, native } = pair;
    if (!await tx.installation(context.workspace, installation)) return;
    if (!await tx.addPair(pair)) {
      if (await tx.pairByOutside(installation, conversation, rule, outside) !== native)
        throw new WorkspaceError("conflict", "The paired message already belongs to another thread.");
      return;
    }
    if (!root) return;
    const parent = privateParentKey(rule, conversation, outside);
    let after = "";
    for (;;) {
      const deliveries = await tx.privateReplies(installation, parent, after);
      for (const delivery of deliveries)
        await events.publish(context, chatPlatformEvents.privateMessage.type, { installation, delivery }, { subject: installation });
      if (deliveries.length < 100) return;
      after = deliveries.at(-1)!;
    }
  });
}
