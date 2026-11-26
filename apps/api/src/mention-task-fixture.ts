import { CHAT_REPOSITORY } from "@open-workspace/chat-server/repository";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";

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
            if (!view.removed && !view.unavailable) placements.set(id, { owner: root.sender, parents: [], boundary: { id: root.conversation, role: "viewer" } });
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
