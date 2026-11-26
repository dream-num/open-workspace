import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, type Member } from "@open-workspace/core/organization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { OUTSIDE_QUEUE } from "@open-workspace/server-core/subscriptions";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { revokedNotice } from "./chat-platform-sender.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

/** Notifications itself needs identity at startup, so the composition connects the two after both start. */
export function registerChatPlatformNotices(tasks: Tasks, registry: CapabilityRegistry, notifications?: Notifications) {
  notifications?.catalog("identity", { "en-US": english, "zh-CN": chinese });
  tasks.define({ kind: revokedNotice, queue: OUTSIDE_QUEUE, description: "Tell the organization's active administrators that a bot token was revoked.",
    async run({ id, platform, installation }: { id: string; platform: string; installation: string }, { context }) {
      if (!notifications) throw new WorkspaceError("not_configured", "Enable Notifications to deliver the chat installation notice.");
      const members = await registry.execute("organization.member.list", {}, { ...context, scopes: ["read"] }) as Member[];
      await notifications.notify(context, { recipients: members.filter(member => member.state === "active" && administers(member.role)).map(member => member.userId),
        app: "identity", category: "revoked", key: `${revokedNotice}:${id}`, title: { id: revokedNotice, params: { installation, platform } } });
    },
  });
}
