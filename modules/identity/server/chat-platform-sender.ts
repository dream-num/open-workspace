import { createHash, randomUUID } from "node:crypto";
import type { ChatPlatformConnector, PlatformAnswer, PlatformFailure, PlatformIdentified, PlatformRequest, PlatformResponse, PlatformSent } from "@open-workspace/core/chat-platform";
import { platformSendTask } from "@open-workspace/core/chat-platform-runs";
import { chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { ATTEMPT_TIMEOUT, OUTSIDE_QUEUE } from "@open-workspace/server-core/subscriptions";
import { backoff, RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { requireLiveReply } from "./chat-platform-deliveries.ts";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { enabledState, type ChatPlatformRepository, type StoredInstallation } from "./chat-platform-repository.ts";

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

interface QueuedIdentification {
  id: string;
  tokenRef: string;
}

export function chatPlatformSender(chat: ChatPlatformServices, transport: GuardedOutsideTransport, tasks: Tasks, audit: AuditRepository) {
  const { repository, platforms, secrets, events, now } = chat;
  // Bearers a platform issued for a stored credential, kept in this process until shortly before they end.
  const issued = new Map<string, { bearer: string; until: number }>();
  const issueKey = (platform: ChatPlatformConnector, credential: string) => platform.platform + ":" + createHash("sha256").update(credential).digest("hex");

  /** The credential itself, or the bearer its platform issues for it (Feishu's tenant access token). */
  async function bearerFor(platform: ChatPlatformConnector, credential: string): Promise<string | PlatformFailure> {
    if (!platform.authorize || !platform.authorized) return credential;
    const key = issueKey(platform, credential);
    const kept = issued.get(key);
    if (kept && kept.until > now()) return kept.bearer;
    issued.delete(key);
    const exchange = platform.authorize(credential);
    if ("failed" in exchange) return exchange;
    let result;
    try {
      result = platform.authorized(await transport({ ...exchange, timeoutMs: ATTEMPT_TIMEOUT }));
    } catch {
      // This request carries the credential in its body, and an error may repeat it.
      throw new WorkspaceError("unavailable", "The chat platform could not answer the request.");
    }
    if ("failed" in result) return result;
    for (const [other, { until }] of issued) if (until <= now()) issued.delete(other);
    // A minute's margin, so that a bearer does not end between this check and the platform reading it.
    issued.set(key, { bearer: result.bearer, until: now() + Math.max(0, result.expiresIn - 60) * 1000 });
    return result.bearer;
  }

  async function transmit<T extends PlatformSent | PlatformIdentified>(platform: ChatPlatformConnector, request: Extract<PlatformRequest, { kind: "request" }>,
    token: string, interpret: (response: PlatformResponse) => T): Promise<T | PlatformFailure> {
    let response;
    let result: T | PlatformFailure;
    const bearer = await bearerFor(platform, token);
    if (typeof bearer !== "string") {
      if (bearer.failed === "rate_limited") throw new WorkspaceError("rate_limited", "The chat platform asked to retry later.");
      return bearer;
    }
    try {
      response = await transport({ method: request.method, url: request.url, body: request.body,
        headers: { ...request.headers, authorization: `Bearer ${bearer}` }, timeoutMs: ATTEMPT_TIMEOUT });
      result = interpret(response);
    } catch {
      // A transport or parser error may contain the authorization header or the platform's raw response.
      throw new WorkspaceError("unavailable", "The chat platform could not answer the request.");
    }
    // Such a refusal may mean the issued bearer ended early. The next request asks for a new one.
    if ("failed" in result && (result.failed === "unknown" || result.failed === "revoked")) issued.delete(issueKey(platform, token));
    const secret = (value: string) => value.includes(token) || value.includes(bearer);
    if (("botUserId" in result && secret(result.botUserId)) || ("message" in result && secret(result.message))) {
      throw new WorkspaceError("invalid_input", "The chat platform returned an invalid identifier.");
    }
    if ("failed" in result && result.failed === "rate_limited") {
      const message = "The chat platform asked to retry later.";
      const wait = response.retryAfterMs;
      if (wait !== undefined && wait >= 0 && Number.isSafeInteger(now() + Math.ceil(wait))) throw new RetryLater(message, Math.ceil(wait));
      throw new WorkspaceError("rate_limited", message);
    }
    return result;
  }

  function connector(row: StoredInstallation) {
    const entry = platforms.get(row.platform);
    if (!entry) throw new WorkspaceError("not_configured", "The chat platform is not installed.");
    return entry.connect(row.botUserId);
  }

  function system(as: ExecutionContext): ExecutionContext {
    return { workspace: as.workspace, actor: SYSTEM_ACTOR, channel: "automation", scopes: [], requestId: as.requestId,
      correlationId: as.correlationId ?? as.requestId, localization: as.localization };
  }

  const changed = (row: StoredInstallation, as: ExecutionContext) => events.publish(as, chatPlatformEvents.changed.type,
    { id: row.id, platform: row.platform, installation: row.installation, change: "updated" }, { subject: row.id });

  async function revoke(store: ChatPlatformRepository, row: StoredInstallation, from: ExecutionContext) {
    if (row.tokenRef) await secrets.write("", row.tokenRef);
    row.tokenRef = undefined;
    const as = system(from);
    row.state = "off";
    row.reason = "revoked";
    row.revokedAt = row.updatedAt = now();
    await store.update(row);
    await changed(row, as);
    await audit.add({ id: randomUUID(), workspace: row.workspace, at: row.updatedAt, actor: as.actor, channel: as.channel,
      capability: revokedNotice, requestId: as.requestId, correlationId: as.correlationId, outcome: "done",
      operation: { resource: { workspace: row.workspace, type: "identity.platform.installation", id: row.id }, ending: "revoked" } });
    await tasks.enqueue(revokedNotice, { platform: row.platform, installation: row.installation }, as);
  }

  async function sendNow(id: string, request: Extract<PlatformRequest, { kind: "request" }>, context: ExecutionContext, deliveryId?: string) {
    const { row, token } = await repository.atomically(async store => {
      const row = await store.installation(context.workspace, id);
      if (row?.state !== "active" || !row.tokenRef) throw new WorkspaceError("precondition_failed", "The chat installation is not active.");
      if (deliveryId !== undefined) {
        if (!chat.grants) throw new WorkspaceError("not_configured", "The platform grant store is unavailable.");
        await requireLiveReply(store, chat.grants, tasks, context, id, deliveryId, now(), true);
      }
      return { row, token: await secrets.read(row.tokenRef) };
    });
    if (!token) throw new WorkspaceError("not_configured", "The installation has no bot token.");
    const platform = connector(row);
    const result = await transmit(platform, request, token, response => platform.sent(response, request));
    if ("failed" in result && result.failed === "revoked") {
      await repository.atomically(async store => {
        const current = await store.installation(context.workspace, id);
        // A refusal for a token replaced while this request was in flight cannot disable its replacement.
        if (current && current.tokenRef === row.tokenRef) await revoke(store, current, context);
      });
    }
    return result;
  }

  tasks.define({ kind: platformSendTask, queue: OUTSIDE_QUEUE, description: "Send a connector request with the installation's current bot token.",
    async run({ id, request, deliveryId }: { id: string; request: PlatformRequest; deliveryId?: string }, { context }) {
      return request.kind === "unsupported" ? request : sendNow(id, request, context, deliveryId);
    },
  });

  async function identify(row: StoredInstallation, token: string) {
    const platform = connector(row);
    const request = platform.identify();
    if (request.kind === "unsupported") return request;
    return transmit(platform, request, token, response => platform.identified(response));
  }

  function stillIdentifying(row: StoredInstallation | undefined, input: QueuedIdentification): row is StoredInstallation {
    return row !== undefined && row.tokenRef === input.tokenRef && !row.botUserId;
  }

  tasks.define({ kind: identifyTask, queue: OUTSIDE_QUEUE, description: "Finish identifying a rate-limited installation with its configured token.",
    async run(input: QueuedIdentification, { context }) {
      const row = await repository.installation(context.workspace, input.id);
      if (!stillIdentifying(row, input)) return;
      const token = await secrets.read(input.tokenRef);
      if (!token) return;
      const result = await identify(row, token);
      await repository.atomically(async store => {
        const current = await store.installation(context.workspace, input.id);
        if (!stillIdentifying(current, input)) return;
        if ("failed" in result && result.failed === "revoked") return revoke(store, current, context);
        if (!("botUserId" in result)) throw new WorkspaceError("invalid_input", "The platform could not identify a bot for this token.");
        current.botUserId = result.botUserId;
        if (current.state !== "off") current.state = enabledState(current);
        current.updatedAt = now();
        await store.update(current);
        await changed(current, context);
      });
    },
  });

  return { identify, revoke, connector, sendNow,
    retryIdentification(as: ExecutionContext, input: QueuedIdentification, error: RetryLater | WorkspaceError) {
      return tasks.enqueue(identifyTask, input, system(as), { runAfter: now() + (error instanceof RetryLater ? error.afterMs : backoff(1)) });
    },
  };
}

export type ChatPlatformSender = ReturnType<typeof chatPlatformSender>;
