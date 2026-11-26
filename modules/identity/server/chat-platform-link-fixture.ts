import { randomUUID } from "node:crypto";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { platformLinkLifetime } from "./chat-platform-repository.ts";

/** Seeds a synthetic speaker's address in the browser test server without contacting a chat platform. */
export function serveLinkFixture({ app, allow }: ServerContext, { repository, grants, now }: ChatPlatformServices) {
  app.post<{ Body: { hash: string; installation: string } }>("/workspace-api/testing/chat-platform-link", {
    preHandler: allow("write"), schema: { hide: true, body: { type: "object", required: ["hash", "installation"],
      properties: { hash: { type: "string", pattern: "^[0-9a-f]{64}$" }, installation: { type: "string", minLength: 1 } } } },
  }, async (request, reply) => {
    const organization = request.principal!.workspace!.id;
    const speaker = await repository.atomically(async store => {
      const row = await store.installation(organization, request.body.installation);
      if (!grants || row?.platform !== "test-chat" || row.state !== "active") return;
      const speaker = { platform: row.platform, workspace: row.installation, user: "test-speaker-" + randomUUID() };
      if (!await store.issueLinkAddress(request.body.hash, { organization, speaker, expiresAt: now() + platformLinkLifetime.default * 60_000 })) return;
      await grants.bindAddress(request.body.hash, row.id);
      return speaker;
    });
    return speaker ?? reply.code(409).send();
  });
}
