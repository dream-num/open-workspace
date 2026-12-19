import { createHash, randomUUID } from "node:crypto";
import type { ChatPlatformConnector, PlatformAnswer, PlatformCredentialRequest, PlatformCredentials, PlatformFailure, PlatformIdentified, PlatformMention, PlatformRequest, PlatformResponse, PlatformSent } from "@open-workspace/core/chat-platform";
import type { PlatformConversations } from "@open-workspace/core/chat-platform-targets";
import { platformSendTask } from "@open-workspace/core/chat-platform-runs";
import { chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { ATTEMPT_TIMEOUT, OUTSIDE_QUEUE } from "@open-workspace/server-core/subscriptions";
import { backoff, RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { forgetCredential, readCredentials, sendable, sendingMark } from "./chat-platform-credentials.ts";
import { requireLiveReply } from "./chat-platform-deliveries.ts";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { enabledState, knownInstallation, usesSocket, type ChatPlatformRepository, type StoredInstallation } from "./chat-platform-repository.ts";

const identifyTask = "identity.platform.identify";
export const revokedNotice = "identity.platform.revoked";

/** Check destinations while the answer is structured, before a connector encodes its request. */
export function platformAnswerRequest(connector: ChatPlatformConnector, answer: PlatformAnswer, workspaceUrl: string | undefined): PlatformRequest {
  if (!answer.links?.length) return connector.answer(answer);
  if (!connector.supports.links) return { kind: "unsupported", feature: "links" };
  const origin = workspaceUrl && URL.parse(workspaceUrl)?.origin;
  const links = answer.links.map(({ text, url }) => {
    const address = URL.parse(url);
    if (address?.protocol !== "https:" || address.origin !== origin) {
      throw new WorkspaceError("invalid_input", "Reply links must use the workspace's public HTTPS address.");
    }
    return { text, url: address.href };
  });
  return connector.answer({ ...answer, links });
}

/** Connectors build these requests without credentials. Only the worker adds the current bearer. */
export function queuePlatformRequest(tasks: Tasks, as: ExecutionContext, id: string, request: PlatformRequest, deliveryId?: string) {
  if (request.kind === "unsupported") return request;
  return tasks.enqueue(platformSendTask, { id, request, deliveryId }, as);
}

/** The header that carries the bearer: Authorization with the connector's scheme, or the header a platform that does
 * not read Authorization names, with the bearer as it is (DingTalk's). */
function presented(platform: ChatPlatformConnector, bearer: string): Record<string, string> {
  return platform.bearerHeader === undefined ? { authorization: `${platform.authorizationScheme ?? "Bearer"} ${bearer}` } : { [platform.bearerHeader]: bearer };
}

/** Attaches the bearer either as the platform's query parameter (WeCom's `access_token`) or as a request header. */
function withBearer(platform: ChatPlatformConnector, request: { url: string; headers: Record<string, string> }, bearer: string): { url: string; headers: Record<string, string> } {
  if (platform.bearerQueryParam !== undefined) {
    const url = new URL(request.url);
    url.searchParams.set(platform.bearerQueryParam, bearer);
    return { url: url.href, headers: { ...request.headers } };
  }
  return { url: request.url, headers: { ...request.headers, ...presented(platform, bearer) } };
}

interface QueuedIdentification {
  id: string;
  /** The mark of what requests were sent with when this was queued. It names references, never a secret. */
  sending: string;
}

export function chatPlatformSender(chat: ChatPlatformServices, transport: GuardedOutsideTransport, tasks: Tasks, audit: AuditRepository) {
  const { repository, platforms, secrets, events, now } = chat;
  // Bearers a platform issued for stored credentials, kept in this process until shortly before they end.
  const issued = new Map<string, { bearer: string; until: number }>();
  const issueKey = (platform: ChatPlatformConnector, credentials: PlatformCredentials, profile?: "privateChannel") =>
    platform.platform + ":" + (profile ?? "app") + ":" + createHash("sha256").update(JSON.stringify(platform.sendsWith.map(id => credentials[id] ?? null))).digest("hex");

  /** The one credential that is the bearer, or the bearer the platform issues for those it is sent with (Feishu's tenant access token). */
  async function bearerFor(platform: ChatPlatformConnector, credentials: PlatformCredentials, profile?: "privateChannel"): Promise<string | PlatformFailure> {
    if (!platform.authorize || !platform.authorized) return credentials[platform.sendsWith[0]] ?? { failed: "unknown" };
    const key = issueKey(platform, credentials, profile);
    const kept = issued.get(key);
    if (kept && kept.until > now()) return kept.bearer;
    issued.delete(key);
    const exchange = platform.authorize(credentials, profile);
    if ("failed" in exchange) return exchange;
    // The secret goes only to the origin the connector names for its exchange.
    if (platform.exchangeOrigin !== undefined && URL.parse(exchange.url)?.origin !== platform.exchangeOrigin) return { failed: "unknown" };
    let result;
    try {
      result = platform.authorized(await transport({ ...exchange, timeoutMs: ATTEMPT_TIMEOUT }), profile);
    } catch {
      // This request carries the credentials in its body, and an error may repeat them.
      throw new WorkspaceError("unavailable", "The chat platform could not answer the request.");
    }
    if ("failed" in result) return result;
    for (const [other, { until }] of issued) if (until <= now()) issued.delete(other);
    // A minute's margin, so that a bearer does not end between this check and the platform reading it.
    issued.set(key, { bearer: result.bearer, until: now() + Math.max(0, result.expiresIn - 60) * 1000 });
    return result.bearer;
  }

  async function transmit<T extends object>(platform: ChatPlatformConnector, request: Extract<PlatformRequest, { kind: "request" }>,
    credentials: PlatformCredentials, interpret: (response: PlatformResponse) => T | PlatformFailure, authorize?: () => Promise<void>, profile?: "privateChannel"): Promise<T | PlatformFailure> {
    let response;
    let result: T | PlatformFailure;
    // The bearer goes only to the origins the connector names, whatever a request was built from.
    if (profile === "privateChannel" && request.method !== "GET") throw new WorkspaceError("forbidden", "The private event credential is read-only here.");
    const origins = profile ? platform.privateOrigins ?? platform.origins : platform.origins;
    if (origins && !origins.includes(URL.parse(request.url)?.origin ?? "")) {
      throw new WorkspaceError("invalid_input", "The chat platform's request goes to an address the connector does not send to.");
    }
    const bearer = await bearerFor(platform, credentials, profile);
    if (typeof bearer !== "string") {
      if (bearer.failed === "rate_limited") throw new WorkspaceError("rate_limited", "The chat platform asked to retry later.");
      if (bearer.failed === "unavailable") throw new WorkspaceError("unavailable", "The chat platform could not answer the request.");
      return bearer;
    }
    if (authorize) await authorize();
    try {
      const authorized = withBearer(platform, request, bearer);
      response = await transport({ method: request.method, url: authorized.url, body: request.body,
        headers: authorized.headers, timeoutMs: ATTEMPT_TIMEOUT });
      result = interpret(response);
    } catch {
      // A transport or parser error may contain the authorization header or the platform's raw response.
      throw new WorkspaceError("unavailable", "The chat platform could not answer the request.");
    }
    // Such a refusal may mean the issued bearer ended early. The next request asks for a new one.
    if ("failed" in result && (result.failed === "unknown" || result.failed === "revoked")) issued.delete(issueKey(platform, credentials, profile));
    const held = [bearer, ...platform.credentials.filter(field => field.secret).map(field => credentials[field.id]).filter(value => value !== undefined)];
    const secret = (value: string) => held.some(one => value.includes(one));
    const named = result as { botUserId?: unknown; message?: unknown };
    if ((typeof named.botUserId === "string" && secret(named.botUserId)) || (typeof named.message === "string" && secret(named.message))) {
      throw new WorkspaceError("invalid_input", "The chat platform returned an invalid identifier.");
    }
    // The platform cannot answer now: the task tries again with the queue's backoff.
    if ("failed" in result && result.failed === "unavailable") throw new WorkspaceError("unavailable", "The chat platform could not answer the request.");
    if ("failed" in result && result.failed === "rate_limited") {
      const message = "The chat platform asked to retry later.";
      const wait = response.retryAfterMs;
      if (wait !== undefined && wait >= 0 && Number.isSafeInteger(now() + Math.ceil(wait))) throw new RetryLater(message, Math.ceil(wait));
      throw new WorkspaceError("rate_limited", message);
    }
    return result;
  }

  /** A send, in the two steps of a platform that opens the conversation first (Discord's and Teams' private message), or in one. */
  async function sendSteps(platform: ChatPlatformConnector, request: Extract<PlatformRequest, { kind: "request" }>, credentials: PlatformCredentials, authorize?: () => Promise<void>) {
    const next = platform.next;
    if (request.pending === undefined || !next) return transmit(platform, request, credentials, response => platform.sent(response, request), authorize);
    let following: Extract<PlatformRequest, { kind: "request" }> | undefined;
    const opened = await transmit(platform, request, credentials, response => {
      const read = next(response, request);
      if ("failed" in read) return read;
      following = read;
      return { message: "opened" };
    }, authorize);
    if ("failed" in opened) return opened;
    const second = following!;
    return transmit(platform, second, credentials, response => platform.sent(response, second), authorize);
  }

  /**
   * One request a kept connection asks for, such as where Discord's Gateway is, with the installation's bearer: its
   * answer as the platform gave it, for the connector to read. A refusal is the connector's to read too.
   */
  async function fetchFor(row: StoredInstallation, credentials: PlatformCredentials, request: Extract<PlatformRequest, { kind: "request" }>): Promise<PlatformResponse> {
    const platform = connector(row);
    if (platform.origins && !platform.origins.includes(URL.parse(request.url)?.origin ?? "")) {
      throw new WorkspaceError("invalid_input", "The chat platform's request goes to an address the connector does not send to.");
    }
    const bearer = await bearerFor(platform, credentials);
    if (typeof bearer !== "string") throw new WorkspaceError(bearer.failed === "rate_limited" ? "rate_limited" : "unavailable", "The chat platform did not issue a bearer.");
    try {
      const authorized = withBearer(platform, request, bearer);
      const { status, body } = await transport({ method: request.method, url: authorized.url, body: request.body,
        headers: authorized.headers, timeoutMs: ATTEMPT_TIMEOUT });
      return { status, body };
    } catch {
      // A transport error may contain the authorization header.
      throw new WorkspaceError("unavailable", "The chat platform could not answer the request.");
    }
  }

  async function bootstrap(row: StoredInstallation, request: PlatformCredentialRequest): Promise<PlatformResponse> {
    const origin = URL.parse(request.url)?.origin;
    if (!origin || !connector(row).origins?.includes(origin)) throw new WorkspaceError("invalid_input", "Unknown socket service.");
    try {
      const { status, body } = await transport({ ...request, timeoutMs: ATTEMPT_TIMEOUT });
      return { status, body };
    } catch {
      throw new WorkspaceError("unavailable", "The chat platform could not open a connection.");
    }
  }

  function connector(row: StoredInstallation) {
    const entry = platforms.get(row.platform, usesSocket(row));
    if (!entry) throw new WorkspaceError("not_configured", "The chat platform is not installed.");
    return entry.connect(row.botUserId);
  }

  function system(as: ExecutionContext): ExecutionContext {
    return { workspace: as.workspace, actor: SYSTEM_ACTOR, channel: "automation", scopes: [], requestId: as.requestId,
      correlationId: as.correlationId ?? as.requestId, localization: as.localization };
  }

  const changed = (row: StoredInstallation, as: ExecutionContext) => events.publish(as, chatPlatformEvents.changed.type,
    { id: row.id, platform: row.platform, installation: knownInstallation(row), change: "updated" }, { subject: row.id });

  /** The platform refused what requests are sent with. Its secrets are forgotten, and what a delivery is checked with stays. */
  async function revoke(store: ChatPlatformRepository, row: StoredInstallation, from: ExecutionContext) {
    const platform = connector(row);
    for (const field of platform.credentials) {
      if (field.secret && platform.sendsWith.includes(field.id)) await forgetCredential(secrets, row, field.id);
    }
    const as = system(from);
    row.state = "off";
    row.reason = "revoked";
    row.revokedAt = now();
    row.updatedAt = Math.max(row.revokedAt, row.updatedAt + 1);
    await store.update(row);
    await changed(row, as);
    await audit.add({ id: randomUUID(), workspace: row.workspace, at: row.updatedAt, actor: as.actor, channel: as.channel,
      capability: revokedNotice, requestId: as.requestId, correlationId: as.correlationId, outcome: "done",
      operation: { resource: { workspace: row.workspace, type: "identity.platform.installation", id: row.id }, ending: "revoked" } });
    await tasks.enqueue(revokedNotice, { platform: row.platform, installation: knownInstallation(row) ?? row.appName }, as);
  }

  async function sendNow(id: string, request: Extract<PlatformRequest, { kind: "request" }>, context: ExecutionContext, deliveryId?: string, authorize?: () => Promise<void>) {
    const { row, credentials } = await repository.atomically(async store => {
      const row = await store.installation(context.workspace, id);
      if (row?.state !== "active" || !sendable(connector(row), row)) throw new WorkspaceError("precondition_failed", "The chat installation is not active.");
      if (deliveryId !== undefined) {
        if (!chat.grants) throw new WorkspaceError("not_configured", "The platform grant store is unavailable.");
        await requireLiveReply(store, chat.grants, tasks, context, id, deliveryId, now(), true);
      }
      return { row, credentials: await readCredentials(secrets, connector(row), row) };
    });
    const platform = connector(row);
    if (!platform.sendsWith.every(id => credentials[id] !== undefined)) throw new WorkspaceError("not_configured", "The installation lacks what it sends with.");
    const result = await sendSteps(platform, request, credentials, authorize);
    if ("failed" in result && result.failed === "revoked") {
      await repository.atomically(async store => {
        const current = await store.installation(context.workspace, id);
        // A refusal for credentials replaced while this request was in flight cannot disable their replacement.
        if (current && sendingMark(platform, current) === sendingMark(platform, row)) await revoke(store, current, context);
      });
    }
    return result;
  }

  tasks.define({ kind: platformSendTask, queue: OUTSIDE_QUEUE, description: "Send a connector request with the installation's current bot token.",
    async run({ id, request, deliveryId }: { id: string; request: PlatformRequest; deliveryId?: string }, { context }) {
      return request.kind === "unsupported" ? request : sendNow(id, request, context, deliveryId);
    },
  });

  async function identify(row: StoredInstallation, credentials: PlatformCredentials): Promise<PlatformIdentified | PlatformFailure | Extract<PlatformRequest, { kind: "unsupported" }>> {
    const platform = connector(row);
    if (platform.bot) {
      // Nothing to look up: the bot follows from a credential. Exchanging the credentials still proves them now.
      const bearer = await bearerFor(platform, credentials);
      if (typeof bearer !== "string") {
        if (bearer.failed === "rate_limited") throw new WorkspaceError("rate_limited", "The chat platform asked to retry later.");
        // The platform said it cannot answer now (Entra's 5xx): identification is queued and tried again, as after a rate
        // limit. A transport that could not reach it at all still answers 503 at once.
        if (bearer.failed === "unavailable") throw new RetryLater("The chat platform could not answer the request.", backoff(1), { unavailable: true });
        return bearer;
      }
      const bot = platform.bot(credentials);
      return bot ? { botUserId: bot } : { failed: "unknown" };
    }
    // A call may name what the administrator entered and is no secret, such as DingTalk's robot code.
    const named = Object.fromEntries(platform.credentials.filter(field => !field.secret && credentials[field.id] !== undefined)
      .map(field => [field.id, credentials[field.id]]));
    const request = platform.identify(named);
    if (request.kind === "unsupported") return request;
    const result = await transmit(platform, request, credentials, response => platform.identified(response, request));
    if ("botUserId" in result && result.installation !== undefined && result.installation !== row.installation) return { failed: "unknown" };
    return result;
  }

  function stillIdentifying(row: StoredInstallation | undefined, input: QueuedIdentification): row is StoredInstallation {
    return row !== undefined && sendingMark(connector(row), row) === input.sending && !row.botUserId;
  }

  tasks.define({ kind: identifyTask, queue: OUTSIDE_QUEUE, description: "Finish identifying a rate-limited installation with its configured credentials.",
    async run(input: QueuedIdentification, { context }) {
      const row = await repository.installation(context.workspace, input.id);
      if (!stillIdentifying(row, input)) return;
      const credentials = await readCredentials(secrets, connector(row), row);
      if (!connector(row).sendsWith.every(id => credentials[id] !== undefined)) return;
      const result = await identify(row, credentials);
      await repository.atomically(async store => {
        const current = await store.installation(context.workspace, input.id);
        if (!stillIdentifying(current, input)) return;
        if ("failed" in result && result.failed === "revoked") return revoke(store, current, context);
        if (!("botUserId" in result)) throw new WorkspaceError("invalid_input", "The platform could not identify a bot for this token.");
        current.botUserId = result.botUserId;
        if (current.state !== "off") current.state = enabledState(current, connector(current));
        current.updatedAt = Math.max(now(), current.updatedAt + 1);
        await store.update(current);
        await changed(current, context);
      });
    },
  });

  /**
   * Whether the speaker is a member of the conversation, asked with the bot's bearer for a platform that does not
   * prove the speaker with the message. Outside any transaction; a refusal of the platform is thrown.
   */
  async function member(row: StoredInstallation, mention: PlatformMention): Promise<boolean | PlatformFailure> {
    const platform = connector(row);
    // A conversation that is the speaker's own by how it is addressed (DingTalk's direct one) has nothing to ask.
    if (platform.ownConversation?.(mention) === true) return true;
    const request = platform.membership?.(mention);
    if (!request || request.kind !== "request" || !platform.member) return { failed: "unknown" };
    const credentials = await readCredentials(secrets, platform, row);
    if (!platform.sendsWith.every(id => credentials[id] !== undefined)) return { failed: "unknown" };
    const result = await transmit(platform, request, credentials, response => {
      const answer = platform.member!(response, mention);
      return typeof answer === "boolean" ? { member: answer } : answer;
    });
    return "member" in result ? result.member : result;
  }

  /**
   * A read of the platform as the installation's app, for its targets: a conversation's name, a page of conversations
   * (BRG-002). It is sent at once with the current credentials and nothing of it is queued or kept.
   */
  async function ask<T extends object>(row: StoredInstallation, request: PlatformRequest, interpret: (response: PlatformResponse) => T | PlatformFailure,
    authorize?: () => Promise<void>, profile?: "privateChannel") {
    if (request.kind === "unsupported") return request;
    if (profile && !row.privateChannelMessages) throw new WorkspaceError("precondition_failed", "Receiving private channel messages is off.");
    const platform = connector(row);
    if (row.state !== "active" || !sendable(platform, row)) throw new WorkspaceError("precondition_failed", "The chat installation is not active.");
    const credentials = await readCredentials(secrets, platform, row);
    return transmit(platform, request, credentials, interpret, authorize, profile);
  }

  return { identify, revoke, connector, sendNow, member, fetchFor, bootstrap, ask,
    retryIdentification(as: ExecutionContext, input: QueuedIdentification, error: RetryLater | WorkspaceError) {
      return tasks.enqueue(identifyTask, input, system(as), { runAfter: now() + (error instanceof RetryLater ? error.afterMs : backoff(1)) });
    },
  };
}

export type ChatPlatformSender = ReturnType<typeof chatPlatformSender>;
