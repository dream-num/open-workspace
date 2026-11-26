import type { WorkspaceDatabase } from "@open-workspace/database/open";
import { privateTaskCapabilities } from "@open-workspace/identity-server/chat-platform-task-page";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";

/** Register with the account modules. The API and worker read the same private task checkpoint. */
export function platformTaskPages(database: Pick<WorkspaceDatabase, "chatPlatforms" | "work">): ServerModule {
  return {
    manifest: { id: "identityplatformtasks", platform: 1, version: "0.1.0", essential: true, requires: [TASKS] },
    async start(context, services) {
      const records = database.work.tasks, store = database.chatPlatforms;
      const fixture = context.config.testing
        ? (await import("./chat-platform-task-fixture.ts")).servePlatformTaskFixture(context, records, store) : undefined;
      return { capabilities: privateTaskCapabilities(records, store, services.get(TASKS), fixture) };
    },
  };
}
