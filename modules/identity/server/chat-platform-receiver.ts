import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import type { PlatformDelivery, PlatformFailure, PlatformFeedback, PlatformMention, PlatformRequest, PlatformStanceAction } from "@open-workspace/core/chat-platform";
import type { ChannelWriteProof } from "@open-workspace/core/chat-platform-targets";
import { chatEventsRoute, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR } from "@open-workspace/core/context";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { LocalizationService } from "@open-workspace/server-core/localization";
import type { ChatPrivateInbox } from "@open-workspace/server-core/chat-targets";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { BoundedRateLimiter, clientIpAddress, parseTrustedProxies } from "@open-workspace/server-core/transport";
import { keptKey, readCredentials } from "./chat-platform-credentials.ts";
import { knownInstallation, usesSocket, type ChatPlatformRepository, type StoredInstallation } from "./chat-platform-repository.ts";
import { resolvePlatformMentionLink } from "./chat-platform-grants.ts";
import { privateLinkRequest, type PrivateRequest, type SendPrivate } from "./chat-platform-links.ts";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { publishedKeys } from "./chat-platform-keys.ts";

// Same limit as the automation callback (modules/automation/server/connections.ts).
const bodyLimit = 1024 * 1024;

/**
 * Ends a transaction that took a signature (DingTalk's) and must ask the platform whether the speaker is a member
 * before it goes on: the signature is given back with everything else, so that the next transaction, with the answer,
 * takes it for the delivery that makes something.
 */
class MembershipFirst extends Error {
  readonly taken: Receipt & { check: PlatformMention };
  constructor(taken: Receipt & { check: PlatformMention }) {
    super("The speaker's membership is asked first.");
    this.taken = taken;
  }
}

/** Whether a platform that does not prove the speaker with the message says they are in the conversation. */
export type MemberCheck = (row: StoredInstallation, mention: PlatformMention) => Promise<boolean | PlatformFailure>;

/**
 * What taking one delivery came to: the answer for the platform, and a private message to send once it is committed,
 * with the neutral notice for the thread where the platform will not let the bot write to the person alone.
 */
export interface Receipt {
  status: number;
  body?: unknown;
  contentType?: string;
  row?: StoredInstallation;
  privateRequest?: PrivateRequest;
  notice?: PlatformRequest;
}

/** What the platform is asked outside the transaction: the keys it publishes, and whether a speaker is a member. */
export interface ReceiverReach {
  transport?: GuardedOutsideTransport;
  member?: MemberCheck;
  inbox?(): ChatPrivateInbox | undefined;
  writeProof?(row: StoredInstallation, proof: ChannelWriteProof): Promise<void>;
  onFeedback?(input: { row: StoredInstallation; feedback: PlatformFeedback; account: string; requestId: string }): Promise<void>;
  onStance?(input: { row: StoredInstallation; stance: PlatformStanceAction; account: string; requestId: string }): Promise<void>;
}

/**
 * The one way a platform's delivery comes in, over HTTP or over a connection the workers keep (BRG-061): the
 * installation's credentials, or the keys the platform publishes, verify it, open it where the platform encrypts, the
 * connector reads it, and it is claimed once by its delivery id and handed over, all in one transaction. Keys, and
 * whether a speaker the platform does not sign is a member of the conversation, are read before and between
 * transactions. `received` is undefined where the bytes that came are not text. `alongside` runs in the same
 * transaction once the delivery is taken, by this call or an earlier one, as a kept connection records where it
 * resumes after it.
 */
export function chatPlatformReceiver(chat: ChatPlatformServices, url: string | undefined, settings?: ConfigurationService, localization?: LocalizationService,
  reach: ReceiverReach = {}) {
  const { platforms, repository, events, secrets, now } = chat;
  // A platform that signs with keys it publishes (Teams) is checked against those keys, read outside any transaction.
  const published = reach.transport && publishedKeys(reach.transport, now);
  type Taken = Receipt & {
    refused?: true;
    check?: PlatformMention;
    writeProof?: ChannelWriteProof;
    feedbackDispatch?: { feedback: PlatformFeedback; account: string };
    stanceDispatch?: { stance: PlatformStanceAction; account: string };
  };

  const taken = (platform: string, installation: string, received: PlatformDelivery | undefined, via: { channel: "http" | "automation"; requestId: string; socketKey?: string },
    alongside: ((store: ChatPlatformRepository) => Promise<void>) | undefined, keys: string | undefined, membership?: boolean): Promise<Taken> =>
    repository.atomically<Taken>(async store => {
      const registered = platforms.get(platform);
      if (!registered) return { status: 404 };
      const row = await store.destination(platform, installation);
      // An installation whose id is not known yet has no address, whatever its placeholder is.
      if (!row || row.state === "off" || knownInstallation(row) === undefined) return { status: 404 };
      // A replacement character introduced by decoding would change the bytes the connector verifies.
      if (!received) return { status: 401 };
      // Only the lease holder may deliver a frame from a credential-authenticated socket. Neither the URL
      // nor a request header can select this path. A mode change or key rotation invalidates the old session.
      const socket = usesSocket(row);
      if (socket !== (via.socketKey !== undefined)) return { status: 404 };
      const connector = platforms.get(platform, socket)?.connect(row.botUserId);
      if (!connector) return { status: 404 };
      if (socket && (via.channel !== "automation" || !alongside || row.state !== "active" || keptKey(row, connector) !== via.socketKey)) return { status: 404 };
      if (received.method === "GET" && connector.challengeMethod !== "GET") return { status: 405 };
      const credentials = socket ? {} : await readCredentials(secrets, connector, row);
      const at = now();
      // Without the platform's keys nothing can be told apart. Answering 503 lets the platform send it again.
      if (connector.signingKeys && keys === undefined) return { status: 503 };
      // An installation whose credentials were not entered yet verifies nothing. A key that does not endorse the
      // delivery's channel is a refusal of its own (Bot Framework: 403).
      const verified = socket || connector.verify(received, credentials, at, keys);
      if (verified === "forbidden") return { status: 403 };
      if (!verified) return { status: 401, refused: true };
      // Where the signature covers its time and not the body (DingTalk), it is taken with the first delivery that
      // carries it: a second one under it makes nothing, so headers seen elsewhere cannot carry another body.
      const signature = connector.signatureId?.(received);
      if (connector.signatureId) {
        if (!signature) return { status: 401 };
        if (!await store.takeSignature(row.id, createHash("sha256").update(signature, "utf8").digest("hex"), at)) return { status: 200 };
      }
      // A platform that encrypts its deliveries is read from the plain body the same credentials open.
      const delivery = !socket && connector.open ? connector.open(received, credentials) : received;
      if (!delivery) return { status: 401 };
      const event = connector.read(delivery);
      // A GET callback may only answer a verification challenge and must never mutate installation state.
      if (received.method === "GET" && event.kind !== "challenge") return { status: 405 };
      // One app's credentials may serve multiple installations. Verify the destination before recording contact.
      const deliveryId = event.kind === "challenge" ? undefined : connector.deliveryId(delivery);
      if (event.kind !== "challenge" && registered.installation(delivery) !== row.installation) {
        if (row.state === "pending") return { status: 200 };
        return { status: deliveryId ? 404 : 400 };
      }
      // Where a delivery names the platform's organization outside what its signature covers (DingTalk's robot's), the
      // first one a verified delivery names is kept with the installation, and a delivery that names another is refused.
      const tenant = event.kind === "challenge" ? undefined : connector.tenant?.(delivery);
      if (tenant !== undefined && row.tenant !== undefined && tenant !== row.tenant) return { status: 403 };
      const pinned = tenant !== undefined && row.tenant === undefined;
      if (pinned) row.tenant = tenant;
      if (pinned && row.verifiedAt !== undefined) await store.update(row);
      const context = { workspace: row.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: via.channel, requestId: via.requestId };
      if (row.verifiedAt === undefined) {
        row.verifiedAt = at;
        row.updatedAt = Math.max(at, row.updatedAt + 1);
        await store.update(row);
        await events.publish(context, chatPlatformEvents.changed.type, { id: row.id, platform, installation, change: "updated" }, { subject: row.id });
      }
      if (event.kind === "challenge") {
        return connector.challengeFormat === "text"
          ? { status: 200, body: event.challenge, contentType: "text/plain; charset=utf-8" }
          : { status: 200, body: { challenge: event.challenge } };
      }
      if (row.state === "pending") return { status: 200 };
      if (!deliveryId) return { status: 400 };
      const proof = row.botUserId && registered.conversations?.pairedText?.binding?.activity(delivery, row.botUserId);
      if (proof) return row.privateChannelMessages ? { status: 200, row, writeProof: proof } : { status: 200 };
      if (await store.delivery(row.id, deliveryId)) {
        await alongside?.(store);
        return { status: 200 };
      }
      if (event.kind === "ignored" && row.privateChannelMessages && connector.speakerSigned) {
        const message = connector.privateMessage?.(delivery);
        const inbox = reach.inbox?.();
        if (message && inbox && message.installation === row.installation && row.privateChannelSince !== undefined && message.sentAt > row.privateChannelSince) {
          const binding = await inbox.binding(row.workspace, { installation: row.id, conversation: message.conversation }, message.sentAt, message.text.length);
          if (binding) {
            const claimed = await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: "private_message", state: "handed",
              privateMessage: { ...binding, installationRevision: row.updatedAt, message } });
            if (claimed) await events.publish(context, chatPlatformEvents.privateMessage.type, { installation: row.id, delivery: deliveryId }, { subject: row.id });
            await alongside?.(store);
            return { status: 200 };
          }
        }
      }
      if (event.kind === "ignored") {
        await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: event.reason, state: "ignored" });
        await alongside?.(store);
        return { status: 200 };
      }
      if (event.kind === "feedback") {
        // Only body-signed platforms may submit feedback on a speaker's behalf (AGP-060: verify confirmed account link!).
        if (!connector.speakerSigned) {
          await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: "not_linked", state: "ignored" });
          await alongside?.(store);
          return { status: 200 };
        }
        const syntheticMention: PlatformMention = {
          installation: event.feedback.installation,
          speaker: event.feedback.speaker,
          text: "",
          conversation: event.feedback.conversation,
          deliveryId: event.feedback.deliveryId,
          sentAt: at,
        };
        const link = await resolvePlatformMentionLink(chat, store, row, syntheticMention, at);
        if (!link) {
          await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: "not_linked", state: "ignored" });
          await alongside?.(store);
          return { status: 200 };
        }
        const claimed = await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: "feedback", state: "handed" });
        await alongside?.(store);
        if (claimed) {
          return { status: 200, row, feedbackDispatch: { feedback: event.feedback, account: link.account } };
        }
        return { status: 200 };
      }
      if (event.kind === "stance") {
        // Only body-signed platforms may record a stated stance on a speaker's behalf (AGP-060: verify confirmed account link!).
        if (!connector.speakerSigned) {
          await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: "not_linked", state: "ignored" });
          await alongside?.(store);
          return { status: 200 };
        }
        const syntheticMention: PlatformMention = {
          installation: event.stance.installation,
          speaker: event.stance.speaker,
          text: "",
          conversation: event.stance.conversation,
          deliveryId: event.stance.deliveryId,
          sentAt: at,
        };
        const link = await resolvePlatformMentionLink(chat, store, row, syntheticMention, at);
        if (!link) {
          await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: "not_linked", state: "ignored" });
          await alongside?.(store);
          return { status: 200 };
        }
        const claimed = await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: "stance", state: "handed" });
        await alongside?.(store);
        if (claimed) {
          return { status: 200, row, stanceDispatch: { stance: event.stance, account: link.account } };
        }
        return { status: 200 };
      }
      const { mention } = event;
      // Where the message does not prove who spoke, the platform is first asked whether they are in the conversation,
      // outside this transaction; this one ends without a claim and runs again with the answer. A connector that
      // cannot ask is refused rather than trusted.
      if (!connector.speakerSigned && (!connector.membership || !connector.member)) return { status: 503 };
      if (!connector.speakerSigned && membership === undefined) {
        // A signature taken here goes back with the transaction, to be taken by the one that has the answer.
        if (signature) throw new MembershipFirst({ status: 0, row, check: mention });
        return { status: 0, row, check: mention };
      }
      if (membership === false) {
        await store.claim({ installationId: row.id, deliveryId, receivedAt: at, outcome: "not_a_member", state: "ignored" });
        await alongside?.(store);
        return { status: 200 };
      }
      const link = await resolvePlatformMentionLink(chat, store, row, mention, at);
      // A speaker the platform could not place inside the installation is heard only once linked, and never invited.
      const outcome = link ? "mention" : mention.outside ? "outside_installation" : "not_linked";
      const claimed = await store.claim({ installationId: row.id, deliveryId, receivedAt: at,
        ...(link ? { outcome: "mention", state: "handed", mention } : { outcome, state: "ignored" }) });
      await alongside?.(store);
      if (claimed && link) {
        await chat.grants!.bindDelivery(row.id, deliveryId, link.item);
        const receipt = await events.publish(context, chatPlatformEvents.mention.type,
          { installation, speaker: mention.speaker, conversation: mention.conversation, deliveryId, account: link.account, delegation: link.delegation }, { subject: row.id });
        if (connector.speakerSigned && registered.conversations?.can.mentions && !mention.directMessage && !mention.outside) {
          const person = { kind: "person" as const, id: link.account, name: link.account };
          await events.publish({ ...context, actor: person, causationId: receipt.id }, chatPlatformEvents.ownMention.type,
            { receipt: receipt.id }, { subject: link.account });
        }
      } else if (claimed && !mention.outside && chat.grants && url && connector.supports.privateReplies) {
        const invitation = await privateLinkRequest(store, chat.grants, connector, row, mention, url, at, settings, localization);
        if (invitation) return { status: 200, row, privateRequest: invitation.request, notice: invitation.notice };
      }
      return { status: 200 };
    });

  return async (platform: string, installation: string, received: PlatformDelivery | undefined, via: { channel: "http" | "automation"; requestId: string; socketKey?: string },
    alongside?: (store: ChatPlatformRepository) => Promise<void>): Promise<Receipt> => {
    const take = (...args: Parameters<typeof taken>): Promise<Taken> => taken(...args).catch((error: unknown) => {
      if (error instanceof MembershipFirst) return error.taken;
      throw error;
    });
    const registered = platforms.get(platform);
    if (!registered) return { status: 404 };
    const signer = registered.connect();
    // Reject GET up front for platforms that do not use GET setup verification, before reading keys, secrets or signatures.
    if (received?.method === "GET" && signer.challengeMethod !== "GET") return { status: 405 };
    const signed = signer.signingKeys !== undefined;
    let keys: string | undefined;
    if (signed) {
      // An address that answers 404 makes nobody read the platform's keys.
      const known = await repository.destination(platform, installation);
      if (!known || known.state === "off" || knownInstallation(known) === undefined) return { status: 404 };
      keys = await published?.current(signer);
    }
    let result = await take(platform, installation, received, via, alongside, keys);
    // The platform may have started signing with a key it added since the keys were read: read them once more, but
    // only when the delivery names a key that is not among them.
    if (signed && keys !== undefined && received && result.refused && (!signer.keyKnown || !signer.keyKnown(received, keys))) {
      const fresher = await published?.refreshed(signer);
      if (fresher !== undefined && fresher !== keys) result = await take(platform, installation, received, via, alongside, keys = fresher);
    }
    if (result.writeProof && result.row) {
      await reach.writeProof?.(result.row, result.writeProof);
      return { status: 200 };
    }
    if (result.feedbackDispatch && result.row) {
      await reach.onFeedback?.({
        row: result.row,
        feedback: result.feedbackDispatch.feedback,
        account: result.feedbackDispatch.account,
        requestId: via.requestId,
      }).catch(() => undefined);
      return { status: 200 };
    }
    if (result.stanceDispatch && result.row) {
      try {
        await reach.onStance?.({
          row: result.row,
          stance: result.stanceDispatch.stance,
          account: result.stanceDispatch.account,
          requestId: via.requestId,
        });
      } catch (error) {
        if (isWorkspaceError(error) && error.code === "not_enabled") {
          return { status: 403, body: error.toBody() };
        }
      }
      return { status: 200 };
    }
    if (result.check && result.row) {
      let answer: boolean | PlatformFailure;
      try { answer = reach.member ? await reach.member(result.row, result.check) : { failed: "unknown" }; }
      catch { answer = { failed: "unavailable" }; }
      // Without an answer nothing is claimed, and the platform sends the delivery again.
      if (typeof answer !== "boolean") return { status: 503 };
      result = await take(platform, installation, received, via, alongside, keys, answer);
      if (result.check) return { status: 503 };
    }
    const { refused: _refused, check: _check, feedbackDispatch: _feedbackDispatch, stanceDispatch: _stanceDispatch, ...receipt } = result;
    return receipt;
  };
}

/**
 * Sends a committed receipt's private message, and where the platform would not let the bot write to the person alone
 * (Teams: the app is not installed for them), the neutral notice in the thread, which says nothing about the link.
 * Network I/O holds no database lock.
 */
export async function sendReceiptPrivately(send: SendPrivate, receipt: Receipt, requestId?: string): Promise<void> {
  if (!receipt.privateRequest || !receipt.row) return;
  const sent = await send(receipt.row, receipt.privateRequest, requestId);
  if (sent && "failed" in sent && sent.failed === "not_in_conversation" && receipt.notice?.kind === "request") {
    await send(receipt.row, receipt.notice, requestId);
  }
}

const CHAT_PLATFORM_EVENTS_IP_LIMIT = 300;

export function serveChatPlatformEvents({ app, config }: ServerContext, chat: ChatPlatformServices,
  send: SendPrivate, settings?: ConfigurationService, localization?: LocalizationService, reach?: ReceiverReach) {
  const receive = chatPlatformReceiver(chat, config.url, settings, localization, reach);
  const trustedProxy = parseTrustedProxies(config.trustedProxies ?? []);
  const rateLimiter = new BoundedRateLimiter({ windowMs: 60_000, maxBuckets: 10_000 });
  const checkEventRateLimit = (request: { raw: Parameters<typeof clientIpAddress>[0] }, reply: { code(status: number): { header(name: string, value: string): { header(name: string, value: string): { send(body: unknown): unknown } } } }) => {
    const ip = clientIpAddress(request.raw, trustedProxy);
    const limit = rateLimiter.check(`chat-events:ip:${ip}`, CHAT_PLATFORM_EVENTS_IP_LIMIT);
    if (!limit.allowed) {
      reply.code(429).header("Cache-Control", "no-store").header("Retry-After", String(limit.retryAfterSeconds))
        .send({ code: "rate_limited", message: "Too many chat platform event deliveries from this network address. Try again later." });
      return false;
    }
    return true;
  };
  void app.register(async scope => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer", bodyLimit }, (_request, body, done) => done(null, body));
    // Signed GET callback URL verification (such as WeCom echostr).
    scope.get<{ Params: { platform: string; installation: string }; Querystring: Record<string, string | string[] | undefined> }>(chatEventsRoute, {
      schema: { summary: "Verify a chat platform callback address", tags: ["identity"],
        description: "Answers a signed GET setup challenge (such as WeCom echostr).",
        params: { type: "object", required: ["platform", "installation"], properties: { platform: { type: "string" }, installation: { type: "string" } } } },
    }, async (request, reply) => {
      if (!checkEventRateLimit(request, reply)) return;
      const { platform, installation } = request.params;
      const entry = chat.platforms.get(platform);
      if (!entry || entry.keep) return reply.code(404).send();
      if (entry.connect().challengeMethod !== "GET") return reply.code(405).send();
      const result = await receive(platform, installation,
        { headers: request.headers, rawBody: "", query: request.query, method: "GET" },
        { channel: "http", requestId: request.id });
      if (result.contentType) reply.type(result.contentType);
      return reply.code(result.status).send(result.body);
    });
    // The platform authenticates the exact body with the installation's credentials, in place of a user session.
    scope.post<{ Params: { platform: string; installation: string }; Querystring: Record<string, string | string[] | undefined>; Body: Buffer }>(chatEventsRoute, {
      bodyLimit,
      schema: { summary: "Receive a signed chat platform event", tags: ["identity"],
        description: "Answers a signed setup challenge or acknowledges an event after its unique delivery claim and any mention hand-over have been committed.",
        params: { type: "object", required: ["platform", "installation"], properties: { platform: { type: "string" }, installation: { type: "string" } } } },
    }, async (request, reply) => {
      if (!checkEventRateLimit(request, reply)) return;
      const { platform, installation } = request.params;
      // A platform whose deliveries come over a connection the workers keep has no address (BRG-061).
      if (chat.platforms.get(platform)?.keep) return reply.code(404).send();
      const text = request.body && isUtf8(request.body)
        ? { headers: request.headers, rawBody: request.body.toString("utf8"), query: request.query, method: "POST" }
        : undefined;
      const result = await receive(platform, installation, text, { channel: "http", requestId: request.id });
      // The address must already exist when the speaker receives it.
      try { await sendReceiptPrivately(send, result, request.id); }
      catch { /* Acknowledge the committed receipt. A fresh mention can request another address. */ }
      if (result.contentType) reply.type(result.contentType);
      return reply.code(result.status).send(result.body);
    });
  });
}
