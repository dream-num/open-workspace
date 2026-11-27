import { randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { PlatformResponse } from "@open-workspace/core/chat-platform";
import {
  chatTargetCapabilities as ops, chatTargetEvents, targetFailureOf, targetFailureReasons, WEBHOOK_ADDRESS,
  type AdministeredTarget, type ChatWebhook, type PlatformConversation, type TargetAudience, type TargetFailure, type TargetSent,
} from "@open-workspace/core/chat-platform-targets";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { targetName, webhookAbilities, type ChatTarget, type TargetAbilities, type TargetDisplay } from "@open-workspace/core/recipient";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ChatTargetQuery, ChatTargets, ChatTargetUse } from "@open-workspace/server-core/chat-targets";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { ATTEMPT_TIMEOUT, OUTSIDE_QUEUE } from "@open-workspace/server-core/subscriptions";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { knownInstallation, type StoredInstallation } from "./chat-platform-repository.ts";
import type { ChatPlatformSender } from "./chat-platform-sender.ts";
import type { ChatTargetRepository, StoredTarget } from "./chat-targets-repository.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";

/*
 * Chat targets (BRG-001 to BRG-006, decision 0071): the places on chat platforms an organization's administrators let
 * messages go, each a webhook for one conversation or a conversation an installed app reaches. Administrators add,
 * change, test and remove them; people find the ones they may send to through CHAT_TARGETS, by name alone (BRG-005).
 *
 * A webhook's address is its credential. It is checked against the platform's own address shape when it is entered,
 * kept in the secret store under a reference, read only to post and never answered, logged or put into an event; a
 * refusal of the transport is said in words that do not repeat it.
 */

export interface ChatTargetServices extends ChatPlatformServices {
  targets: ChatTargetRepository;
  sender: ChatPlatformSender;
  transport: GuardedOutsideTransport;
  tasks: Tasks;
  memberships?: Memberships;
}

/** Up to this many pages of an app's conversations are read for one search: 2,000 Slack channels, 1,000 Feishu groups. */
const SEARCH_PAGES = 10;
const SEARCH_RESULTS = 50;
export const targetSendTask = "identity.platform.target.send";

const failure = (why: TargetFailure): TargetSent => ({ sent: false, why, reason: targetFailureReasons[why] });
const none: TargetAbilities = { post: false, threadReply: false, edit: false, mentions: false, ordinaryMessages: false, directMessages: false, files: false };

/** The name a target is shown by, folded, so that two that look alike are found to (BRG-002). */
export const shownName = (display: TargetDisplay) => targetName(display).normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase("en-US");

/** Whether a name answers what was typed: from its start, or the start of one of its words. */
function matches(query: string, ...names: (string | undefined)[]) {
  const wanted = query.trim().replace(/^#/, "").toLocaleLowerCase();
  if (!wanted) return true;
  return names.some(name => {
    const text = name?.replace(/^#/, "").toLocaleLowerCase();
    return Boolean(text && (text.startsWith(wanted) || text.split(/[\s·#._-]+/).some(word => word.startsWith(wanted))));
  });
}

/**
 * Posts to each webhook no faster than its platform takes (BRG-053): the posts of the last span are counted per target
 * in this process, and one more waits for the first of them to leave the span.
 */
function postWindows(now: () => number) {
  const sent = new Map<string, number[]>();
  return {
    /** Milliseconds to wait before the next post, or 0 when it may go now, in which case it is counted. */
    take(target: string, webhook: ChatWebhook): number {
      const at = now();
      const longest = Math.max(...webhook.limits.windows.map(window => window.seconds)) * 1000;
      const times = (sent.get(target) ?? []).filter(time => time > at - longest);
      let wait = 0;
      for (const { posts, seconds } of webhook.limits.windows) {
        const inside = times.filter(time => time > at - seconds * 1000);
        if (inside.length >= posts) wait = Math.max(wait, inside[inside.length - posts] + seconds * 1000 - at);
      }
      if (wait === 0) times.push(at);
      sent.set(target, times);
      return wait;
    },
  };
}

export function chatTargets(chat: ChatTargetServices) {
  const { targets, platforms, repository, secrets, events, sender, transport, tasks, now } = chat;
  const windows = postWindows(now);

  function platformName(row: Pick<StoredTarget, "platform" | "connection">) {
    if (row.connection === "webhook") return platforms.webhook(row.platform)?.name ?? row.platform;
    return platforms.get(row.platform)?.conversations?.name ?? row.platform;
  }
  const displayOf = (row: Pick<StoredTarget, "platform" | "connection" | "workspaceName" | "name">): TargetDisplay =>
    ({ platform: platformName(row), ...(row.workspaceName ? { workspace: row.workspaceName } : {}), conversation: row.name });
  /** What it can do: what its connector declares now (BRG-003). A webhook only posts. */
  function abilities(row: StoredTarget): TargetAbilities {
    if (row.connection === "webhook") return platforms.webhook(row.platform) ? { ...webhookAbilities } : { ...none };
    return { ...(platforms.get(row.platform)?.conversations?.can ?? none) };
  }
  const target = (row: StoredTarget): ChatTarget => ({ id: row.id, platform: row.platform, connection: row.connection, kind: row.kind, display: displayOf(row), can: abilities(row) });
  function view(row: StoredTarget): AdministeredTarget {
    const webhook = row.connection === "webhook" ? platforms.webhook(row.platform) : undefined;
    const fields = webhook ? [WEBHOOK_ADDRESS, ...webhook.secrets.map(field => field.id)] : Object.keys(row.secrets);
    return { ...target(row), ...(row.installation ? { installation: row.installation } : {}), audience: row.audience,
      ...(row.connection === "webhook" ? { secrets: fields.map(id => ({ id, set: Boolean(row.secrets[id]) })) } : {}),
      ...(row.tested ? { tested: row.tested } : {}), createdAt: row.createdAt, updatedAt: row.updatedAt, createdBy: row.createdBy };
  }

  const changed = (as: ExecutionContext, row: StoredTarget, change: "created" | "updated" | "removed" | "tested", sent?: boolean) =>
    events.publish(as, chatTargetEvents.changed.type, { id: row.id, platform: row.platform, connection: row.connection, change, ...(sent === undefined ? {} : { sent }) }, { subject: row.id });

  function admin<Input>(definition: CapabilityDefinition, run: (input: Input, as: ExecutionContext) => unknown): Capability {
    return { definition, run(input, as) {
      if (!administers(as.role) && !as.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only an organization administrator can manage chat targets.");
      return run(input as Input, as);
    } };
  }
  async function existing(store: ChatTargetRepository, as: ExecutionContext, id: string) {
    const row = await store.get(as.workspace, id);
    if (!row) throw new WorkspaceError("not_found", "There is no such chat target in this organization.");
    return row;
  }
  async function installationOf(as: ExecutionContext, id: string) {
    const row = await repository.installation(as.workspace, id);
    if (!row) throw new WorkspaceError("not_found", "There is no such chat installation in this organization.");
    const conversations = platforms.get(row.platform)?.conversations;
    if (!conversations) throw new WorkspaceError("unsupported", "This platform's app does not reach conversations as targets yet.");
    return { row, conversations };
  }
  /** A read through the app, refused in words when the platform does not answer (BRG-004). */
  async function ask<T extends object>(installation: StoredInstallation, request: Parameters<ChatPlatformSender["ask"]>[1], read: (response: PlatformResponse) => T | { failed: Parameters<typeof targetFailureOf>[0] }) {
    let result;
    try {
      result = await sender.ask(installation, request, read as never) as T | { failed: Parameters<typeof targetFailureOf>[0] } | { kind: "unsupported" };
    } catch (error) {
      const why: TargetFailure = error instanceof RetryLater || (error instanceof WorkspaceError && error.code === "rate_limited") ? "rate_limited"
        : error instanceof WorkspaceError && error.code === "precondition_failed" ? "connection_off" : "unreachable";
      throw new WorkspaceError("unavailable", targetFailureReasons[why], { detail: { why }, retryable: why === "rate_limited" });
    }
    if ("kind" in result) throw new WorkspaceError("unsupported", "This platform's app may not read its conversations.");
    if ("failed" in result) {
      const why = targetFailureOf(result.failed);
      throw new WorkspaceError(why === "not_in_conversation" ? "invalid_input" : "unavailable", targetFailureReasons[why], { detail: { why } });
    }
    return result as T;
  }
  function audienceOf(audience: TargetAudience | undefined): TargetAudience {
    if (!audience) return { who: "everyone" };
    if (audience.who === "groups") {
      if (!audience.groups?.length) throw new WorkspaceError("invalid_input", "Name the groups whose members may send to this target.");
      return { who: "groups", groups: [...new Set(audience.groups)] };
    }
    if (audience.groups?.length) throw new WorkspaceError("invalid_input", "Groups are named only when the target is for members of groups.");
    return { who: audience.who };
  }
  function checkedAddress(webhook: ChatWebhook, address: string) {
    const refused = webhook.check(address);
    if (refused) throw new WorkspaceError("invalid_input", refused);
    return address.trim();
  }
  function checkedSecrets(webhook: ChatWebhook, entered: Record<string, string> = {}) {
    const declared = new Set(webhook.secrets.map(field => field.id));
    for (const id of Object.keys(entered)) if (!declared.has(id)) throw new WorkspaceError("invalid_input", `A ${webhook.name} webhook keeps no secret with that id.`);
    return entered;
  }
  /** Writes what was entered into the secret store, each under a reference of its own, and forgets what it replaces. */
  async function keep(row: StoredTarget, entered: Record<string, string>) {
    for (const [id, value] of Object.entries(entered)) {
      const kept = row.secrets[id];
      if (kept) await secrets.write("", kept.ref);
      row.secrets[id] = { ref: await secrets.write(value) };
    }
  }
  async function save(store: ChatTargetRepository, row: StoredTarget, create: boolean) {
    const shown = shownName(displayOf(row));
    if (!(create ? await store.create(row, shown) : await store.update(row, shown))) {
      throw new WorkspaceError("conflict", `Another target is shown as "${targetName(displayOf(row))}" or reaches the same conversation. Give this one a name that tells them apart.`);
    }
  }

  /** Sends a text to a target, as its connection allows, and says why it was not sent (BRG-004). */
  async function send(as: ExecutionContext, row: StoredTarget, text: string): Promise<TargetSent & { retryAfterMs?: number }> {
    if (row.connection === "webhook") {
      const webhook = platforms.webhook(row.platform);
      const kept = row.secrets[WEBHOOK_ADDRESS];
      if (!webhook || !kept) return failure("connection_off");
      const address = await secrets.read(kept.ref);
      if (!address || webhook.check(address)) return failure("removed");
      const wait = windows.take(row.id, webhook);
      if (wait > 0) return { ...failure("rate_limited"), retryAfterMs: wait };
      const values: Record<string, string> = {};
      for (const field of webhook.secrets) {
        const ref = row.secrets[field.id]?.ref;
        const value = ref ? await secrets.read(ref) : undefined;
        if (value) values[field.id] = value;
      }
      const post = webhook.post(address, text, values, now());
      let response;
      try {
        response = await transport({ method: "POST", url: post.url, headers: post.headers, body: post.body, timeoutMs: ATTEMPT_TIMEOUT });
      } catch {
        // The transport's words may repeat the address, which is a secret.
        return failure("unreachable");
      }
      const result = webhook.posted(response);
      return !result.sent && result.why === "rate_limited" && response.retryAfterMs !== undefined ? { ...result, retryAfterMs: response.retryAfterMs } : result;
    }
    const installation = row.installation ? await repository.installation(as.workspace, row.installation) : undefined;
    if (!installation || installation.state !== "active" || !row.conversation) return failure("connection_off");
    const request = sender.connector(installation).answer({ conversation: row.conversation, text });
    if (request.kind === "unsupported") return failure("unknown");
    try {
      const result = await sender.sendNow(installation.id, request, as);
      return "failed" in result ? failure(targetFailureOf(result.failed)) : { sent: true };
    } catch (error) {
      if (error instanceof RetryLater) return { ...failure("rate_limited"), retryAfterMs: error.afterMs };
      if (error instanceof WorkspaceError && error.code === "rate_limited") return failure("rate_limited");
      if (error instanceof WorkspaceError && error.code === "precondition_failed") return failure("connection_off");
      return failure("unreachable");
    }
  }

  function testText(as: ExecutionContext, row: StoredTarget) {
    const catalog: Record<string, string> = as.localization?.uiLocale === "zh-CN" ? chinese : english;
    return (catalog["identity.platformTarget.test"] ?? english["identity.platformTarget.test"]).replace("{target}", targetName(displayOf(row)));
  }

  // A send another module queues (BR3): it waits within the platform's rate rather than failing (BRG-053).
  tasks.define({ kind: targetSendTask, queue: OUTSIDE_QUEUE, description: "Send a text to a chat target through its webhook or its app.",
    async run({ id, text }: { id: string; text: string }, { context }) {
      const row = await targets.get(context.workspace, id);
      if (!row) return failure("removed");
      const result = await send(context, row, text);
      if (!result.sent && result.why === "rate_limited") throw new RetryLater(result.reason, result.retryAfterMs ?? 1000);
      return result.sent ? { sent: true } : { sent: false, why: result.why, reason: result.reason };
    },
  });

  const capabilities: Capability[] = [
    admin(ops.webhooks, () => platforms.webhooks().map(webhook => ({ platform: webhook.platform, name: webhook.name, secrets: [...webhook.secrets], can: { ...webhookAbilities } }))),
    admin<{ installation: string; query?: string }>(ops.conversations, async (input, as) => {
      const { row, conversations } = await installationOf(as, input.installation);
      if (!conversations.list || !conversations.listed) throw new WorkspaceError("unsupported", "This platform's app may not list its conversations.");
      const found: PlatformConversation[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < SEARCH_PAGES && found.length < SEARCH_RESULTS; page++) {
        const listed = await ask(row, conversations.list(cursor), conversations.listed);
        found.push(...listed.conversations.filter(item => matches(input.query ?? "", item.name)));
        cursor = listed.next;
        if (!cursor) break;
      }
      return { conversations: found.slice(0, SEARCH_RESULTS) };
    }),
    admin(ops.list, async (_input, as) => (await targets.list(as.workspace)).map(view)),
    admin<{ id: string }>(ops.get, async (input, as) => view(await existing(targets, as, input.id))),
    admin<{ platform: string; connection: "webhook" | "app"; address?: string; secrets?: Record<string, string>; installation?: string; link?: string;
      conversationId?: string; conversation?: string; workspace?: string; audience?: TargetAudience }>(ops.create, async (input, as) => {
      const at = now();
      const row: StoredTarget = { id: randomUUID(), workspace: as.workspace, platform: input.platform, connection: input.connection, kind: "conversation",
        name: input.conversation?.trim() ?? "", ...(input.workspace?.trim() ? { workspaceName: input.workspace.trim() } : {}), secrets: {},
        audience: audienceOf(input.audience), createdBy: as.actor.id, createdAt: at, updatedAt: at };
      let entered: Record<string, string> = {};
      if (input.connection === "webhook") {
        const webhook = platforms.webhook(input.platform);
        if (!webhook) throw new WorkspaceError("not_found", "No webhook of this platform is registered on this server.");
        if (input.installation !== undefined || input.link !== undefined || input.conversationId !== undefined) {
          throw new WorkspaceError("invalid_input", "A webhook posts to its own conversation: give its address, not an installation, a link or a conversation.");
        }
        if (!input.address) throw new WorkspaceError("invalid_input", "Paste the webhook's address.");
        if (!row.name) throw new WorkspaceError("invalid_input", "Name the conversation the webhook posts to.");
        entered = { [WEBHOOK_ADDRESS]: checkedAddress(webhook, input.address), ...checkedSecrets(webhook, input.secrets) };
        for (const field of webhook.secrets) if (field.required && !entered[field.id]) throw new WorkspaceError("invalid_input", `A ${webhook.name} webhook needs its ${field.id}.`);
      } else {
        if (input.address !== undefined || input.secrets !== undefined) throw new WorkspaceError("invalid_input", "An app's target keeps no address or secret: the installation sends.");
        if (!input.installation) throw new WorkspaceError("invalid_input", "Choose the installation whose app reaches the conversation.");
        const { row: installation, conversations } = await installationOf(as, input.installation);
        if (installation.platform !== input.platform) throw new WorkspaceError("invalid_input", "The installation is of another platform.");
        if ((input.link === undefined) === (input.conversationId === undefined)) throw new WorkspaceError("invalid_input", "Paste a link to the conversation, or choose it by name.");
        let conversation = input.conversationId;
        if (input.link !== undefined) {
          const link = conversations.link(input.link);
          if (!link) throw new WorkspaceError("invalid_input", `This is not a link to a ${conversations.name} conversation the app can reach. Copy the conversation's link on ${conversations.name}, or find it by name.`);
          const known = knownInstallation(installation);
          if (link.workspace !== undefined && known !== undefined && link.workspace !== known) throw new WorkspaceError("invalid_input", `This link is to another ${conversations.name} workspace than the app's installation.`);
          conversation = link.conversation;
          if (!row.workspaceName && link.workspaceName) row.workspaceName = link.workspaceName;
        }
        row.installation = installation.id;
        row.conversation = conversation;
        if (!row.name) {
          if (!conversations.describe || !conversations.described) throw new WorkspaceError("invalid_input", "Name the conversation: the app may not read its name.");
          row.name = (await ask(installation, conversations.describe(conversation!), conversations.described)).name;
        }
      }
      return targets.atomically(async store => {
        await keep(row, entered);
        await save(store, row, true);
        await changed(as, row, "created");
        return view(row);
      });
    }),
    admin<{ id: string; address?: string; secrets?: Record<string, string>; conversation?: string; workspace?: string; audience?: TargetAudience }>(ops.update, (input, as) => targets.atomically(async store => {
      const row = await existing(store, as, input.id);
      let entered: Record<string, string> = {};
      if (input.address !== undefined || input.secrets !== undefined) {
        const webhook = row.connection === "webhook" ? platforms.webhook(row.platform) : undefined;
        if (!webhook) throw new WorkspaceError("invalid_input", "Only a webhook keeps an address and secrets.");
        entered = { ...(input.address !== undefined ? { [WEBHOOK_ADDRESS]: checkedAddress(webhook, input.address) } : {}), ...checkedSecrets(webhook, input.secrets) };
      }
      if (input.conversation !== undefined) row.name = input.conversation.trim();
      if (!row.name) throw new WorkspaceError("invalid_input", "Name the conversation.");
      if (input.workspace !== undefined) row.workspaceName = input.workspace.trim() || undefined;
      if (input.audience !== undefined) row.audience = audienceOf(input.audience);
      await keep(row, entered);
      // A new address is another conversation, perhaps: what the last test said no longer holds.
      if (entered[WEBHOOK_ADDRESS]) row.tested = undefined;
      row.updatedAt = Math.max(now(), row.updatedAt + 1);
      await save(store, row, false);
      await changed(as, row, "updated");
      return view(row);
    })),
    admin<{ id: string }>(ops.remove, (input, as) => targets.atomically(async store => {
      const row = await store.get(as.workspace, input.id);
      if (!row) return { removed: false };
      await store.remove(as.workspace, row.id);
      for (const { ref } of Object.values(row.secrets)) await secrets.write("", ref);
      await changed(as, row, "removed");
      return { removed: true };
    })),
    admin<{ id: string }>(ops.test, async (input, as) => {
      const row = await existing(targets, as, input.id);
      const { retryAfterMs: _wait, ...result } = await send(as, row, testText(as, row));
      return targets.atomically(async store => {
        const current = await store.get(as.workspace, row.id);
        if (!current) return result;
        current.tested = { at: now(), sent: result.sent, ...(result.sent ? {} : { why: result.why, reason: result.reason }) };
        current.updatedAt = Math.max(now(), current.updatedAt + 1);
        await store.update(current, shownName(displayOf(current)));
        await changed(as, current, "tested", result.sent);
        return result;
      });
    }),
  ];

  /** Whether a target may be offered now: its connection is registered and on. */
  async function usable(row: StoredTarget) {
    if (row.connection === "webhook") return Boolean(platforms.webhook(row.platform) && row.secrets[WEBHOOK_ADDRESS]);
    if (!platforms.get(row.platform)?.conversations || !row.installation) return false;
    return (await repository.installation(row.workspace, row.installation))?.state === "active";
  }
  /**
   * Who may send to a target for a use (BRG-006): never a guest; a target kept for rules only for a conversation's
   * rule; one for groups only for their members. Which targets a conversation may reach (BRG-034) is the
   * organization's policy of BR7, and where a bridged message may go (BRG-014) waits for the sync of BR9: neither
   * narrows anything yet.
   */
  async function mayUse(context: ExecutionContext, row: StoredTarget, use: ChatTargetUse, groups: () => Promise<string[]>) {
    if (context.role === "guest" || context.actor.kind === "system") return false;
    if (row.audience.who === "rules") return use.purpose === "rule";
    if (row.audience.who === "everyone") return true;
    const mine = await groups();
    return Boolean(row.audience.groups?.some(group => mine.includes(group)));
  }
  function groupsOf(context: ExecutionContext) {
    let groups: Promise<string[]> | undefined;
    return () => groups ??= chat.memberships?.groupsOf(context.workspace, context.actor.id) ?? Promise.resolve([]);
  }

  /** The outside places a person may send to (CHAT_TARGETS), by name alone (BRG-005). */
  const port: ChatTargets = {
    async mine() {
      // "Me on <platform>" needs a platform whose app writes to one person and the person's linked account there; no
      // connector here declares direct messages for targets yet.
      return [];
    },
    async conversations(context: ExecutionContext, query: ChatTargetQuery) {
      if (context.role === "guest") return [];
      const groups = groupsOf(context);
      const found: ChatTarget[] = [];
      for (const row of await targets.list(context.workspace)) {
        if (found.length >= query.limit) break;
        const display = displayOf(row);
        if (!matches(query.text, display.conversation, display.workspace, display.platform, targetName(display))) continue;
        if (await mayUse(context, row, query, groups) && await usable(row)) found.push(target(row));
      }
      return found;
    },
    async people() {
      return [];
    },
    async get(context: ExecutionContext, ids: string[], use: ChatTargetUse) {
      if (context.role === "guest") return [];
      const groups = groupsOf(context);
      const found: ChatTarget[] = [];
      for (const id of new Set(ids)) {
        const row = await targets.get(context.workspace, id);
        if (row && await mayUse(context, row, use, groups) && await usable(row)) found.push(target(row));
      }
      return found;
    },
  };

  return { capabilities, port, send };
}

export type ChatTargetService = ReturnType<typeof chatTargets>;

/** Queues a text for a target, sent by the worker within the platform's rate (BRG-053). */
export function queueTargetSend(tasks: Tasks, as: ExecutionContext, id: string, text: string) {
  return tasks.enqueue(targetSendTask, { id, text }, as);
}
