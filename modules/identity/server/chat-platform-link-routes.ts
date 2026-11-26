import { createHmac } from "node:crypto";
import { routes } from "@open-workspace/core/api";
import { platformLinkEvents } from "@open-workspace/core/chat-platform-installations";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { grantDurations } from "@open-workspace/core/grant";
import { contextFor } from "@open-workspace/server-core/capabilities";
import { readCookie } from "@open-workspace/server-core/cookies";
import type { ServerContext } from "@open-workspace/server-core/module";
import { nameConsentResources } from "./apps.ts";
import { approvePlatformLink, platformLinkOffer } from "./chat-platform-grants.ts";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { serveLinkFixture } from "./chat-platform-link-fixture.ts";
import { linkDigest } from "./chat-platform-links.ts";

export function servePlatformLinkPage(context: ServerContext, chat: ChatPlatformServices, origin: string, sessionCookie: string) {
  const { app, allow } = context;
  const { repository, events, grants, now } = chat;
  if (context.config.testing) serveLinkFixture(context, chat);
  const token = { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" };
  const selected = { type: "array", minItems: 1, items: { type: "object", required: ["index", "duration"], additionalProperties: false,
    properties: { index: { type: "integer", minimum: 0 }, duration: { enum: grantDurations } } } };
  for (const confirm of [false, true]) {
    app.post<{ Body: { token: string; selected?: unknown } }>(confirm ? routes.platformLinkConfirm : routes.platformLinkRequest, {
      preHandler: allow(confirm ? "write" : "read"),
      schema: { summary: confirm ? "Approve a chat account link and grant items" : "Preview a chat account link and requested items",
        tags: ["identity"], body: { type: "object", required: confirm ? ["token", "selected"] : ["token"],
          additionalProperties: false, properties: confirm ? { token, selected } : { token } } },
    }, async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      const principal = request.principal!;
      const session = readCookie(request.headers.cookie, sessionCookie);
      if (request.headers.origin !== origin || !session || principal.via || principal.kind !== "person") return reply.code(403).send();
      const account = principal.user.id, organization = principal.workspace!.id;
      const hash = linkDigest(request.body.token);
      const result = await repository.atomically(async store => {
        const at = now();
        const address = await store.linkAddress(organization, hash, at);
        const local = address && await grants?.addressInstallation(organization, hash);
        const row = local && await store.installation(organization, local);
        const offer = row && await platformLinkOffer(chat, row, origin);
        if (!address || !offer) return { status: 410 };
        // The person must see this exact account, installation, item order and duration policy before approving.
        const tag = '"' + createHmac("sha256", session).update(JSON.stringify([organization, account, hash, offer])).digest("hex") + '"';
        if (!confirm) return { status: 200, tag, body: { speaker: address.speaker, organization: { id: organization, name: principal.workspace!.name },
          account: principal.user, ...offer } };
        if (request.headers["if-match"] !== tag) return { status: 412 };
        if (!await store.takeLinkAddress(organization, address.speaker, hash, at)) return { status: 410 };
        const created = await store.createLink(organization, address.speaker, account, at);
        if (!created) {
          const links = await store.links(organization, account);
          const { platform, workspace, user } = address.speaker;
          if (!links.some(link => link.revokedAt === undefined && link.speaker.platform === platform &&
            link.speaker.workspace === workspace && link.speaker.user === user)) return { status: 409 };
        }
        const as = contextFor(principal, "page", request.id);
        await approvePlatformLink(chat, as, address.speaker, offer, request.body.selected, at);
        if (created) await events.publish(as, platformLinkEvents.created.type, { speaker: address.speaker, account });
        return { status: 204 };
      }).catch((error: unknown) => {
        if (isWorkspaceError(error) && (error.code === "invalid_input" || error.code === "forbidden")) {
          return { status: error.code === "forbidden" ? 403 : 400, body: error.toBody(), tag: undefined };
        }
        throw error;
      });
      if (result.tag) {
        await nameConsentResources(result.body.items, principal.workspace!, contextFor(principal, "page", request.id), chat.catalog);
        reply.header("ETag", result.tag);
      }
      return reply.code(result.status).send(result.body);
    });
  }
}
