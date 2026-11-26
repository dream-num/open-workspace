import { randomUUID } from "node:crypto";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { platformLinkLifetime } from "./chat-platform-repository.ts";

/** Seeds a synthetic speaker's address in the browser test server without contacting a chat platform. */
export function serveLinkFixture({ app, allow }: ServerContext, { repository, now }: ChatPlatformServices) {
  app.post<{ Body: { hash: string } }>("/workspace-api/testing/chat-platform-link", {
    preHandler: allow("write"), schema: { hide: true, body: { type: "object", required: ["hash"],
      properties: { hash: { type: "string", pattern: "^[0-9a-f]{64}$" } } } },
  }, async (request, reply) => {
    const speaker = { platform: "test-chat", workspace: "test-team", user: "test-speaker-" + randomUUID() };
    const issued = await repository.issueLinkAddress(request.body.hash, { organization: request.principal!.workspace!.id,
      speaker, expiresAt: now() + platformLinkLifetime.default * 60_000 });
    return issued ? speaker : reply.code(409).send();
  });
}
