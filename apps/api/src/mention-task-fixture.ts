import { CHAT_REPOSITORY } from "@open-workspace/chat-server/repository";
import type { AuthorizationDetail } from "@open-workspace/core/grant";
import type { AppsRepository } from "@open-workspace/identity-server/apps-repository";
import type { TaskBinding } from "@open-workspace/server-core/task-credentials";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

// Identity will provide these two operations when connector consent lands.
export function mentionConsentFixture(apps: () => AppsRepository) {
  return {
    grantItems: (binding: TaskBinding) => apps().grantItemsOf(binding.person, binding.workspace, binding.client),
    async consentUrl(binding: TaskBinding, details: AuthorizationDetail[]) {
      return "/#/authorize?" + new URLSearchParams({ client_id: binding.client, authorization_details: JSON.stringify(details) });
    },
  };
}

// Stand in for the pending Chat thread resolver. The real Chat reader decides whether this caller can see the root.
export const mentionThreadFixture: ServerModule = {
  manifest: { id: "mentionthreadfixture", version: "0.1.0", platform: PLATFORM_API, testing: true,
    requires: [CHAT_REPOSITORY, AUTHORIZATION, CAPABILITIES] },
  start(_host, services) {
    const chat = services.get(CHAT_REPOSITORY);
    const capabilities = services.get(CAPABILITIES);
    services.get(AUTHORIZATION).register({
      type: "chat.thread",
      async resolve(workspace, ids, context) {
        const placements = new Map<string, Placement>();
        for (const id of ids) {
          const root = await chat.message(workspace, id);
          if (!root || root.thread || root.removedAt || workspace !== context.workspace) continue;
          try {
            const view = await capabilities.execute("chat.message.get", { conversation: root.conversation, message: id }, context) as { removed?: object; unavailable?: boolean };
            if (view.removed || view.unavailable) continue;
            const room = await capabilities.execute("chat.conversation.get", { conversation: root.conversation }, context) as { may: { post: { allowed: boolean } } };
            placements.set(id, { owner: "", parents: [], boundary: { id: root.conversation, role: room.may.post.allowed ? "commenter" : "viewer" } });
          } catch (error) {
            if (!isWorkspaceError(error) || !["forbidden", "not_found"].includes(error.code)) throw error;
          }
        }
        return placements;
      },
    });
    return {};
  },
};
