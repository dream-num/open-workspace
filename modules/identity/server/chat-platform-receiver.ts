import { isUtf8 } from "node:buffer";
import { chatEventsRoute, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";

// Same limit as the automation callback (modules/automation/server/connections.ts).
const bodyLimit = 1024 * 1024;

export function serveChatPlatformEvents({ app }: ServerContext, { platforms, repository, events, secrets, now }: ChatPlatformServices) {
  void app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit }, (_request, body, done) => done(null, body));
    // The platform authenticates the exact body with the installation's signing secret, in place of a user session.
    scope.post<{ Params: { platform: string; installation: string }; Body: Buffer }>(chatEventsRoute, {
      bodyLimit,
      schema: { summary: "Receive a signed chat platform event", tags: ["identity"],
        description: "Answers a signed setup challenge or acknowledges an event after its unique delivery claim and any mention hand-over have been committed.",
        params: { type: "object", required: ["platform", "installation"], properties: { platform: { type: "string" }, installation: { type: "string" } } } },
    }, async (request, reply) => {
      const { platform, installation } = request.params;
      const registered = platforms.get(platform);
      if (!registered) return reply.code(404).send();
      const result = await repository.atomically(async store => {
        const row = await store.destination(platform, installation);
        if (!row || row.state === "off") return { status: 404 };
        // A replacement character introduced by decoding would change the bytes the connector verifies.
        if (!request.body || !isUtf8(request.body)) return { status: 401 };
        const delivery = { headers: request.headers, rawBody: request.body.toString("utf8") };
        const secret = row.signingRef && await secrets.read(row.signingRef);
        const connector = registered.connect(row.botUserId);
        const at = now();
        if (!secret || !connector.verify(delivery, secret, at)) return { status: 401 };
        const event = connector.read(delivery);
        if (event.kind === "challenge") return { status: 200, body: { challenge: event.challenge } };
        if (row.state === "pending") return { status: 200 };
        const deliveryId = connector.deliveryId(delivery);
        if (!deliveryId) return { status: 400 };
        // Installations of the same app may share its signing secret. Bind even ignored events to the signed destination.
        if (registered.installation(delivery) !== row.installation) return { status: 404 };
        const mention = event.kind === "mention" ? event.mention : undefined;
        const claimed = await store.claim({ installationId: row.id, deliveryId, receivedAt: at,
          outcome: event.kind === "mention" ? "mention" : event.reason, state: mention ? "handed" : "ignored", mention });
        if (claimed && mention) {
          await events.publish({ workspace: row.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "http", requestId: request.id }, chatPlatformEvents.mention.type,
            { installation, speaker: mention.speaker, conversation: mention.conversation, deliveryId }, { subject: row.id });
        }
        return { status: 200 };
      });
      return reply.code(result.status).send(result.body);
    });
  });
}
