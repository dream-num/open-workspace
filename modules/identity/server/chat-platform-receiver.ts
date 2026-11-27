import { isUtf8 } from "node:buffer";
import { chatEventsRoute, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import type { PlatformFailure, PlatformMention, PlatformRequest, PlatformSent } from "@open-workspace/core/chat-platform";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { LocalizationService } from "@open-workspace/server-core/localization";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { readCredentials } from "./chat-platform-credentials.ts";
import { knownInstallation, type StoredInstallation } from "./chat-platform-repository.ts";
import { resolvePlatformMentionLink } from "./chat-platform-grants.ts";
import { privateLinkRequest, type PrivateRequest, type SendPrivate } from "./chat-platform-links.ts";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { publishedKeys } from "./chat-platform-keys.ts";

// Same limit as the automation callback (modules/automation/server/connections.ts).
const bodyLimit = 1024 * 1024;

/** Whether a platform that does not prove the speaker with the message says they are in the conversation. */
export type MemberCheck = (row: StoredInstallation, mention: PlatformMention) => Promise<boolean | PlatformFailure>;

export function serveChatPlatformEvents({ app, config }: ServerContext, chat: ChatPlatformServices,
  send: SendPrivate, settings?: ConfigurationService, localization?: LocalizationService, transport?: GuardedOutsideTransport, member?: MemberCheck) {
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
      // An address that answers 404 makes nobody read the platform's keys.
      const known = await repository.destination(platform, installation);
      if (!known || known.state === "off" || knownInstallation(known) === undefined) return reply.code(404).send();
      const signer = registered.connect();
      const signed = signer.signingKeys !== undefined;
      const received = { headers: request.headers, rawBody: request.body && isUtf8(request.body) ? request.body.toString("utf8") : "" };
      type Outcome = { status: number; body?: unknown; refused?: true; row?: StoredInstallation; privateRequest?: PrivateRequest;
        notice?: PlatformRequest; check?: PlatformMention };
      const receive = (keys: string | undefined, membership?: boolean) => repository.atomically(async (store): Promise<Outcome> => {
        const row = await store.destination(platform, installation);
        // An installation whose id is not known yet has no address, whatever its placeholder is.
        if (!row || row.state === "off" || knownInstallation(row) === undefined) return { status: 404 };
        // A replacement character introduced by decoding would change the bytes the connector verifies.
        if (!request.body || !isUtf8(request.body)) return { status: 401 };
        const connector = registered.connect(row.botUserId);
        const credentials = await readCredentials(secrets, connector, row);
        const at = now();
        // Without the platform's keys nothing can be told apart. Answering 503 lets the platform send it again.
        if (signed && keys === undefined) return { status: 503 };
        // An installation whose credentials were not entered yet verifies nothing. A key that does not endorse the
        // delivery's channel is a refusal of its own (Bot Framework: 403).
        const verified = connector.verify(received, credentials, at, keys);
        if (verified === "forbidden") return { status: 403 };
        if (!verified) return { status: 401, refused: true };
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
        // Where the message does not prove who spoke, the platform is first asked whether they are in the conversation,
        // outside this transaction; this one ends without a claim and runs again with the answer. A connector that
        // cannot ask is refused rather than trusted.
        if (!connector.speakerSigned && (!connector.membership || !connector.member)) return { status: 503 };
        if (!connector.speakerSigned && membership === undefined) return { status: 0, row, check: mention };
        if (membership === false) {
          await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: "not_a_member", state: "ignored" });
          return { status: 200 };
        }
        const link = await resolvePlatformMentionLink(chat, store, row, mention, at);
        const claimed = await store.claim({ installationId: row.id, deliveryId, receivedAt: at,
          ...(link ? { outcome: "mention", state: "handed", mention } : { outcome: "not_linked", state: "ignored" }) });
        if (claimed && link) {
          await chat.grants!.bindDelivery(row.id, deliveryId, link.item);
          await events.publish({ workspace: row.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "http", requestId: request.id }, chatPlatformEvents.mention.type,
            { installation, speaker: mention.speaker, conversation: mention.conversation, deliveryId, account: link.account, delegation: link.delegation }, { subject: row.id });
        } else if (claimed && chat.grants && config.url && connector.supports.privateReplies) {
          const invitation = await privateLinkRequest(store, chat.grants, connector, row, mention, config.url, at, settings, localization);
          if (invitation) return { status: 200, row, privateRequest: invitation.request, notice: invitation.notice };
        }
        return { status: 200 };
      });
      let keys = signed ? await published?.current(signer) : undefined;
      let result = await receive(keys);
      // The platform may have started signing with a key it added since the keys were read: read them once more, but
      // only when the delivery names a key that is not among them.
      if (signed && keys !== undefined && result.refused && (!signer.keyKnown || !signer.keyKnown(received, keys))) {
        const fresher = await published?.refreshed(signer);
        if (fresher !== undefined && fresher !== keys) result = await receive(keys = fresher);
      }
      if (result.check && result.row) {
        let answer: boolean | PlatformFailure;
        try { answer = member ? await member(result.row, result.check) : { failed: "unknown" }; }
        catch { answer = { failed: "unavailable" }; }
        // Without an answer nothing is claimed, and the platform sends the delivery again.
        if (typeof answer !== "boolean") return reply.code(503).send();
        result = await receive(keys, answer);
        if (result.check) return reply.code(503).send();
      }
      // The address must already exist when the speaker receives it. Network I/O holds no database lock.
      if (result.privateRequest && result.row) {
        let sent: PlatformSent | void = undefined;
        try { sent = await send(result.row, result.privateRequest, request.id); }
        catch { /* Acknowledge the committed receipt. A fresh mention can request another address. */ }
        // The platform would not let the bot write to the person alone (Teams: the app is not installed for them). A
        // neutral notice in the thread says what to do, and nothing about the link.
        if (sent && "failed" in sent && sent.failed === "not_in_conversation" && result.notice?.kind === "request") {
          try { await send(result.row, result.notice, request.id); }
          catch { /* The receipt stands either way. */ }
        }
      }
      return reply.code(result.status).send(result.body);
    });
  });
}
