import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, type Member } from "@open-workspace/core/organization";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { OUTSIDE_QUEUE } from "@open-workspace/server-core/subscriptions";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { revokedNotice } from "./chat-platform-sender.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

/** Notifications can depend on Identity, so its consumer starts as a companion of the accounts module. */
export const chatPlatformNotices: ServerModule = {
  manifest: {
    id: "identitynotices",
    version: "0.1.0",
    platform: 1,
    essential: true,
    requires: [TASKS, CAPABILITIES],
    optional: [NOTIFICATIONS],
    attentionKinds: [
      {
        id: "identitynotices.bot.revoked",
        defaultLevel: "P1",
        decision: false,
        p0Criteria: "Only P0 when the revoked chat platform bot token blocks emergency incident notifications.",
        description: "Administrative alert that an external chat platform bot credential was revoked.",
      },
    ],
  },
  start(_context, services) {
    const notifications = services.find(NOTIFICATIONS);
    const tasks = services.get(TASKS), registry = services.get(CAPABILITIES);
    notifications?.catalog("identity", { "en-US": english, "zh-CN": chinese });
    tasks.define({ kind: revokedNotice, queue: OUTSIDE_QUEUE, description: "Tell the organization's active administrators that a bot token was revoked.",
      async run({ platform, installation }: { platform: string; installation: string }, { context, task }) {
        if (!notifications) throw new WorkspaceError("not_configured", "Enable Notifications to deliver the chat installation notice.");
        const members = await registry.execute("organization.member.list", {}, { ...context, scopes: ["read"] }) as Member[];
        await notifications.notify(context, { recipients: members.filter(member => member.state === "active" && administers(member.role)).map(member => member.userId),
          app: "identity", category: "revoked", key: `${revokedNotice}:${task.id}`, title: { id: revokedNotice, params: { installation, platform } } });
      },
    });
    return {};
  },
};
