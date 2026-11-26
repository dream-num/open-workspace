import { createHmac } from "node:crypto";
import { routes } from "@open-workspace/core/api";
import { platformLinkEvents } from "@open-workspace/core/chat-platform-installations";
import { contextFor } from "@open-workspace/server-core/capabilities";
import { readCookie } from "@open-workspace/server-core/cookies";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { serveLinkFixture } from "./chat-platform-link-fixture.ts";
import { linkDigest } from "./chat-platform-links.ts";

export function servePlatformLinkPage(context: ServerContext, chat: ChatPlatformServices, origin: string, sessionCookie: string) {
  const { app, allow } = context;
  const { repository, events, now } = chat;
  if (context.config.testing) serveLinkFixture(context, chat);
  const body = { type: "object", required: ["token"], additionalProperties: false, properties: { token: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } } };
  for (const confirm of [false, true]) {
    app.post<{ Body: { token: string } }>(confirm ? routes.platformLinkConfirm : routes.platformLinkRequest, {
      preHandler: allow(confirm ? "write" : "read"),
      schema: { summary: confirm ? "Confirm a chat account link" : "Preview a chat account link", tags: ["identity"], body },
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const principal = request.principal!;
      const session = readCookie(request.headers.cookie, sessionCookie);
      if (request.headers.origin !== origin || !session || principal.via || principal.kind !== "person") return reply.code(403).send();
      const account = principal.user.id, organization = principal.workspace!.id;
      const hash = linkDigest(request.body.token);
      // Keep the approval tied to the preview even if another tab signs in or switches organization.
      const tag = '"' + createHmac("sha256", session).update(JSON.stringify([organization, account, hash])).digest("hex") + '"';
      if (!confirm) {
        const address = await repository.linkAddress(organization, hash, now());
        if (!address) return reply.code(410).send();
        return reply.header("ETag", tag).send({ speaker: address.speaker,
          organization: { id: organization, name: principal.workspace!.name }, account: principal.user });
      }
      if (request.headers["if-match"] !== tag) return reply.code(412).send();
      const status = await repository.atomically(async store => {
        const at = now();
        const address = await store.linkAddress(organization, hash, at);
        if (!address || !await store.takeLinkAddress(organization, address.speaker, hash, at)) return 410;
        if (!await store.createLink(organization, address.speaker, account, at)) return 409;
        await events.publish(contextFor(principal, "page", request.id), platformLinkEvents.created.type, { speaker: address.speaker, account });
        return 204;
      });
      return reply.code(status).send();
    });
  }
}
