import { isUtf8 } from "node:buffer";
import { chatEventsRoute, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { LocalizationService } from "@open-workspace/server-core/localization";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { readCredentials } from "./chat-platform-credentials.ts";
import { knownInstallation } from "./chat-platform-repository.ts";
import { resolvePlatformMentionLink } from "./chat-platform-grants.ts";
import { privateLinkRequest, type SendPrivate } from "./chat-platform-links.ts";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { publishedKeys } from "./chat-platform-keys.ts";

// Same limit as the automation callback (modules/automation/server/connections.ts).
const bodyLimit = 1024 * 1024;

export function serveChatPlatformEvents({ app, config }: ServerContext, chat: ChatPlatformServices,
  send: SendPrivate, settings?: ConfigurationService, localization?: LocalizationService, transport?: GuardedOutsideTransport) {
  const { platforms, repository, events, secrets, now } = chat;
  // A platform that signs with keys it publishes (Teams) is checked against those keys, read outside any transaction.
  const published = transport && publishedKeys(transport, now);
  void app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit }, (_request, body, done) => done(null, body));
    // The platform authenticates the exact body with the installation's credentials, in place of a user session.
    scope.post<{ Params: { platform: string; installation: string }; Body: Buffer }>(chatEventsRoute, {
      bodyLimit,
      schema: { summary: "Receive a signed chat platform event", tags: ["identity"],
        description: "Answers a signed setup challenge or acknowledges an event after its unique delivery claim and any mention hand-over have been committed.",
        params: { type: "object", required: ["platform", "installation"], properties: { platform: { type: "string" }, installation: { type: "string" } } } },
    }, async (request, reply) => {
      const { platform, installation } = request.params;
      const registered = platforms.get(platform);
      if (!registered) return reply.code(404).send();
      const signer = registered.connect();
      const signed = signer.signingKeys !== undefined;
      const receive = (keys: string | undefined) => repository.atomically(async store => {
        const row = await store.destination(platform, installation);
        // An installation whose id is not known yet has no address, whatever its placeholder is.
        if (!row || row.state === "off" || knownInstallation(row) === undefined) return { status: 404 };
        // A replacement character introduced by decoding would change the bytes the connector verifies.
        if (!request.body || !isUtf8(request.body)) return { status: 401 };
        const received = { headers: request.headers, rawBody: request.body.toString("utf8") };
        const connector = registered.connect(row.botUserId);
        const credentials = await readCredentials(secrets, connector, row);
        const at = now();
        // Without the platform's keys nothing can be told apart. Answering 503 lets the platform send it again.
        if (signed && keys === undefined) return { status: 503 };
        // An installation whose credentials were not entered yet verifies nothing.
        if (!connector.verify(received, credentials, at, keys)) return { status: 401, refused: true };
        // A platform that encrypts its deliveries is read from the plain body the same credentials open.
        const delivery = connector.open ? connector.open(received, credentials) : received;
        if (!delivery) return { status: 401 };
        const event = connector.read(delivery);
        // One app's credentials may serve multiple installations. Verify the destination before recording contact.
        const deliveryId = event.kind === "challenge" ? undefined : connector.deliveryId(delivery);
        if (event.kind !== "challenge" && registered.installation(delivery) !== row.installation) {
          if (row.state === "pending") return { status: 200 };
          return { status: deliveryId ? 404 : 400 };
        }
        if (row.verifiedAt === undefined) {
          row.verifiedAt = row.updatedAt = at;
          await store.update(row);
          await events.publish({ workspace: row.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "http", requestId: request.id },
            chatPlatformEvents.changed.type, { id: row.id, platform, installation, change: "updated" }, { subject: row.id });
        }
        if (event.kind === "challenge") return { status: 200, body: { challenge: event.challenge } };
        if (row.state === "pending") return { status: 200 };
        if (!deliveryId) return { status: 400 };
        if (await store.delivery(row.id, deliveryId)) return { status: 200 };
        if (event.kind === "ignored") {
          await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: event.reason, state: "ignored" });
          return { status: 200 };
        }
        const { mention } = event;
        const link = await resolvePlatformMentionLink(chat, store, row, mention, at);
        const claimed = await store.claim({ installationId: row.id, deliveryId, receivedAt: at,
          ...(link ? { outcome: "mention", state: "handed", mention } : { outcome: "not_linked", state: "ignored" }) });
        if (claimed && link) {
          await chat.grants!.bindDelivery(row.id, deliveryId, link.item);
          await events.publish({ workspace: row.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "http", requestId: request.id }, chatPlatformEvents.mention.type,
            { installation, speaker: mention.speaker, conversation: mention.conversation, deliveryId, account: link.account, delegation: link.delegation }, { subject: row.id });
        } else if (claimed && chat.grants && config.url && connector.supports.privateReplies) {
          const privateRequest = await privateLinkRequest(store, chat.grants, connector, row, mention, config.url, at, settings, localization);
          if (privateRequest) return { status: 200, row, privateRequest };
        }
        return { status: 200 };
      });
      let keys = signed ? await published?.current(signer) : undefined;
      let result: Awaited<ReturnType<typeof receive>> = await receive(keys);
      // The platform may have started signing with a key it added since the keys were read. Read them once more.
      if (signed && keys !== undefined && "refused" in result) {
        const fresher = await published?.refreshed(signer);
        if (fresher !== undefined && fresher !== keys) result = await receive(keys = fresher);
      }
      // The address must already exist when the speaker receives it. Network I/O holds no database lock.
      if ("privateRequest" in result && result.privateRequest) {
        try { await send(result.row!, result.privateRequest, request.id); }
        catch { /* Acknowledge the committed receipt. A fresh mention can request another address. */ }
      }
      return reply.code(result.status).send("body" in result ? result.body : undefined);
    });
  });
}
