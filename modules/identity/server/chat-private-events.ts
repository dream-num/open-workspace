import { createHash } from "node:crypto";
import { chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { ChatPrivateInbox, PrivateChannelAddress } from "@open-workspace/server-core/chat-targets";
import { OUTSIDE_QUEUE } from "@open-workspace/server-core/subscriptions";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { publicPlatformSettings } from "./chat-platform-repository.ts";
import type { ChatPlatformSender } from "./chat-platform-sender.ts";
import type { ChatTargetRepository } from "./chat-targets-repository.ts";

const discover = "identity.privatechannel.discover", poll = "identity.privatechannel.poll";
const minute = 60_000, day = 24 * 60 * minute;
interface Installation { id: string; revision: number }
interface Window extends Installation {
  conversation: string; rule: string; version: number; since: number;
  start: number; end: number; mode: "live" | "reconcile"; cursor?: string;
}

export function privateConversationWorkers(chat: ChatPlatformServices, targets: ChatTargetRepository, tasks: Tasks,
  sender: ChatPlatformSender, inboxOf: () => ChatPrivateInbox | undefined) {
  const queue = (kind: string, input: Installation, as: ExecutionContext, key: string, at: number) =>
    tasks.enqueue(kind, input, { workspace: as.workspace, actor: SYSTEM_ACTOR, channel: "automation", scopes: [], requestId: as.requestId },
      { idempotencyKey: createHash("sha256").update(JSON.stringify([kind, input.id, input.revision, key])).digest("hex"), priority: "batch", runAfter: at });
  async function installation(workspace: string, input: Installation) {
    const row = await chat.repository.installation(workspace, input.id);
    return row?.privateChannelMessages && row.state === "active" && row.privateChannelSince !== undefined && row.updatedAt === input.revision &&
      chat.platforms.get(row.platform)?.conversations?.privateEvents ? row : undefined;
  }

  chat.events.subscribe({ name: "identity.privateChannelEventDiscovery", types: [chatPlatformEvents.changed.type],
    wants: event => Boolean(chat.platforms.get((event.data as { platform: string }).platform)?.conversations?.privateEvents),
    async handle(event) {
      const row = await chat.repository.installation(event.workspace, (event.data as { id: string }).id);
      if (!row?.privateChannelMessages || row.state !== "active") return;
      await queue(discover, { id: row.id, revision: row.updatedAt }, { workspace: event.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: event.id }, "first", chat.now());
    },
  });

  tasks.define({ kind: discover, queue: OUTSIDE_QUEUE, description: "Find enabled, explicitly paired chat spaces for an authenticated event reader.",
    async run(input: Installation, { context, task }) {
      const row = await installation(context.workspace, input), inbox = inboxOf();
      if (!row || !inbox?.pollAuthority) return {};
      const now = chat.now();
      for (const target of await targets.list(context.workspace)) {
        if (target.connection !== "app" || target.installation !== row.id || !target.conversation) continue;
        const address = { installation: row.id, conversation: target.conversation };
        const auth = await inbox.pollAuthority(context.workspace, address);
        if (!auth) continue;
        const since = Math.max(auth.since, row.privateChannelSince!);
        for (const mode of ["live", "reconcile"] as const) {
          const start = Math.max(since, now - 27 * day);
          const window: Window = { ...input, conversation: address.conversation, rule: auth.rule, version: auth.version, since, mode,
            start, end: Math.max(start + 1, now) };
          await queue(poll, window, context, [auth.rule, auth.version, mode, "first"].join("/"), now + (mode === "live" ? 0 : day));
        }
      }
      await queue(discover, input, context, task.id, now + minute);
      return {};
    } });

  tasks.define({ kind: poll, queue: OUTSIDE_QUEUE, description: "Read one authorized page of stable message changes from the paired space.",
    async run(input: Window, { context, task }) {
      const row = await installation(context.workspace, input), inbox = inboxOf();
      const api = row && chat.platforms.get(row.platform)?.conversations?.privateEvents;
      if (!row || !api || !inbox?.pollAuthority) return {};
      const address: PrivateChannelAddress = { installation: row.id, conversation: input.conversation };
      const live = async (checkProvider = false) => {
        if (!await installation(context.workspace, input)) return false;
        const current = await inbox.pollAuthority!(context.workspace, address, checkProvider);
        return current?.rule === input.rule && current.version === input.version && Math.max(current.since, row.privateChannelSince!) === input.since;
      };
      const check = async () => { if (!await live()) throw new WorkspaceError("forbidden", "The source pairing changed."); };
      const schedule = (window: Window, delay: number) => queue(poll, window, context, task.id, chat.now() + delay);
      if (!await live()) return {};
      if (input.end > chat.now()) { await schedule(input, input.end - chat.now()); return {}; }
      try {
        if (!await live(true)) { await schedule(input, 5 * minute); return {}; }
        let window = input;
        if (input.start < chat.now() - 28 * day) {
          // A delayed page may have fallen outside the provider's retention. Restart a readable window after consent.
          const start = Math.max(input.since, chat.now() - 27 * day);
          window = { ...input, start, end: Math.max(start + 1, input.end), cursor: undefined };
        }
        const result = await sender.ask(row, api.list(address.conversation, window.start, window.end, window.cursor), response =>
          api.read(response, address.conversation, row.installation, publicPlatformSettings(row), window), check, "privateChannel");
        if ("failed" in result || "kind" in result) { await schedule(window, 5 * minute); return {}; }
        for (const item of result.events) {
          const msg = item.message;
          if (item.at <= window.start || item.at > window.end || msg.sentAt <= input.since || msg.installation !== row.installation ||
              msg.conversation !== input.conversation || "speaker" in msg && msg.speaker.platform !== row.platform) continue;
          const delivery = "space-event:" + createHash("sha256").update(JSON.stringify([input.conversation, item.id])).digest("hex");
          if (await chat.repository.delivery(row.id, delivery)) continue;
          if (item.threadName) {
            if (!api.root || !api.rootOf) continue;
            const thread = item.threadName;
            const parent = await sender.ask(row, api.root(input.conversation, thread), response => api.rootOf!(response, input.conversation, thread), check, "privateChannel");
            if ("failed" in parent) throw new WorkspaceError("unavailable", "The provider could not verify the thread root.");
            if ("kind" in parent || !parent.message) continue;
            msg.thread = parent.message;
          }
          await check();
          await chat.repository.atomically(async store => {
            const active = await store.installation(context.workspace, row.id);
            if (!active?.privateChannelMessages || active.state !== "active" || active.updatedAt !== input.revision) return;
            const grant = await inbox.binding(context.workspace, address, msg.sentAt, msg.text.length);
            if (grant?.rule !== input.rule || grant.version !== input.version) return;
            const claimed = await store.claim({ installationId: row.id, deliveryId: delivery, receivedAt: chat.now(), outcome: "private_message",
              state: "handed", privateMessage: { ...grant, installationRevision: active.updatedAt, message: api.currentText ? { ...msg, text: "" } : msg } });
            if (claimed) await chat.events.publish(context, chatPlatformEvents.privateMessage.type, { installation: row.id, delivery }, { subject: row.id });
          });
        }
        if (result.next) {
          // All query parameters stay frozen across pages. An invalid repeating cursor restarts the window after backoff.
          await schedule({ ...window, cursor: result.next === window.cursor ? undefined : result.next }, result.next === window.cursor ? minute : 0);
        } else {
          const now = chat.now(), next = input.mode === "live" ? Math.max(input.since, window.end - 5 * minute) : Math.max(input.since, now - 27 * day);
          await schedule({ ...window, cursor: undefined, start: next, end: Math.max(next + 1, now + (input.mode === "live" ? minute : day)) }, input.mode === "live" ? minute : day);
        }
      } catch (error) {
        if (!(error instanceof RetryLater) && (!isWorkspaceError(error) || !["unavailable", "forbidden", "rate_limited", "precondition_failed", "not_found"].includes(error.code))) throw error;
        await schedule(input, error instanceof RetryLater ? Math.max(minute, error.afterMs) : 5 * minute);
      }
      return {};
    } });
}
