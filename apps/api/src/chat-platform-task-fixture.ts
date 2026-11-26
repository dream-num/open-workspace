import { randomUUID } from "node:crypto";
import { platformAgentRunTask, type PlatformTaskView } from "@open-workspace/core/chat-platform-runs";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contextFor } from "@open-workspace/server-core/capabilities";
import { fingerprintOf } from "@open-workspace/server-core/idempotency";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { TaskRepository } from "@open-workspace/server-core/tasks/repository";
import type { ChatPlatformRepository } from "@open-workspace/identity-server/chat-platform-repository";

const question = "Which month should I use?";
const lease = "identity.platform.task.browser-fixture";

/** The shared browser server has no model. Seed only a synthetic delivery of its stand-in platform. */
export function servePlatformTaskFixture({ app, allow }: ServerContext, records: TaskRepository, store: ChatPlatformRepository) {
  app.post<{ Body: { installation: string } }>("/workspace-api/testing/chat-platform-task", {
    preHandler: allow("write"), schema: { hide: true, body: { type: "object", additionalProperties: false,
      required: ["installation"], properties: { installation: { type: "string", minLength: 1 } } } },
  }, async (request, reply) => {
    const as = contextFor(request.principal!, "page", request.id);
    if (as.actor.kind !== "person" || as.delegation || as.actor.agent) return reply.code(403).send();
    return store.atomically(async tx => {
      const installation = await tx.installation(as.workspace, request.body.installation);
      if (installation?.platform !== "test-chat" || installation.state !== "active") return reply.code(409).send();
      const deliveryId = randomUUID(), at = Date.now(), installationId = installation.id;
      const id = fingerprintOf(platformAgentRunTask, [installationId, deliveryId]);
      await tx.claim({ installationId, deliveryId, state: "handed", outcome: "mention", receivedAt: at,
        mention: { installation: installation.installation, speaker: { platform: "test-chat", workspace: installation.installation, user: "fixture-speaker" },
          text: "Prepare the monthly summary.", conversation: "fixture-room", deliveryId, sentAt: at } });
      await records.add({ id, kind: platformAgentRunTask, queue: "capabilities", priority: "interactive", workspace: as.workspace,
        actor: as.actor, scopes: as.scopes, requestId: as.requestId, correlationId: as.requestId, createdAt: at, state: "waiting",
        attempts: 1, maxAttempts: 1, runAfter: Date.UTC(9999, 0, 1), cancelRequested: false,
        input: { installationId, deliveryId }, checkpoint: { browserFixture: true, question } });
      return { id };
    });
  });

  return async (view: PlatformTaskView) => {
    await records.atomically(async tx => {
      const task = await tx.get(view.id);
      if (view.platform !== "test-chat" || !(task?.checkpoint as { browserFixture?: boolean } | undefined)?.browserFixture) {
        throw new WorkspaceError("not_configured", "The Workspace Agent answer service is unavailable.");
      }
      if (task?.state !== "waiting") throw new WorkspaceError("conflict", "The task is not waiting for an answer.");
      // Only this stand-in's suspended task can finish here. The SQLite/API cases exercise an injected running agent.
      const at = Date.now();
      await tx.take(task.id, lease, at, at + 60_000);
      await tx.saveCheckpoint(task.id, lease, at, { browserFixture: true });
      await tx.finish(task.id, lease, { state: "done", at });
    });
  };
}
