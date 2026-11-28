import type { WorkspaceDatabase } from "@open-workspace/database/open";
import { answerThroughRuns, privateTaskCapabilities } from "@open-workspace/identity-server/chat-platform-task-page";
import { AGENT_RUNS } from "@open-workspace/server-core/agent-runs";
import type { ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";

/**
 * Register with the account modules. The API and worker read the same private task checkpoint. The owner's decision
 * goes to the run through AP6's `AGENT_RUNS.answer`, found when it is given, since the agent's module starts on its own.
 */
export function platformTaskPages(database: Pick<WorkspaceDatabase, "chatPlatforms" | "work" | "platformGrants">): ServerModule {
  return {
    manifest: { id: "identityplatformtasks", platform: 1, version: "0.1.0", essential: true, requires: [TASKS], optional: [{ ...AGENT_RUNS, lookup: "on-use" }] },
    async start(context, services) {
      const records = database.work.tasks, store = database.chatPlatforms, tasks = services.get(TASKS);
      const runs = () => services.find(AGENT_RUNS);
      const answer = answerThroughRuns(runs, tasks);
      const handOver = context.config.testing
        ? (await import("./chat-platform-task-fixture.ts")).servePlatformTaskFixture(context, records, store, answer) : answer;
      return { capabilities: privateTaskCapabilities(records, store, tasks, handOver, runs, database.platformGrants) };
    },
  };
}
