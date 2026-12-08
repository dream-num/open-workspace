import { createHash, randomUUID } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { PlatformResponse } from "@open-workspace/core/chat-platform";
import { mentionSourceCapabilities } from "./chat-mention-sources.ts";
import {
  chatTargetCapabilities as ops, chatTargetEvents, targetFailureOf, targetFailureReasons, WEBHOOK_ADDRESS,
  type AdministeredTarget, type ChatConversations, type ChatWebhook, type PlatformConversation, type TargetAudience, type TargetFailure, type TargetSent,
} from "@open-workspace/core/chat-platform-targets";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, isWorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import { recipientPurposes, targetName, webhookAbilities, type ChatTarget, type TargetAbilities, type TargetDisplay } from "@open-workspace/core/recipient";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { ruleActorId, type ChatForwardDispatch, type ChatForwardFile, type ChatForwardReview, type ChatTargetQuery, type ChatTargets, type ChatTargetUse, type PrivateChannelAddress, type QueuedSend } from "@open-workspace/server-core/chat-targets";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { ATTEMPT_TIMEOUT, OUTSIDE_QUEUE } from "@open-workspace/server-core/subscriptions";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import { knownInstallation, inAppWorkspace, publicPlatformSettings, type StoredInstallation, type PlatformMessagePair } from "./chat-platform-repository.ts";
import type { ChatPlatformSender } from "./chat-platform-sender.ts";
import type { ChatTargetRepository, StoredTarget } from "./chat-targets-repository.ts";
import english from "./messages.ts";
import { recordPrivatePair } from "./chat-private-pairs.ts";
import { channelWriteStatus, chatTargetWrites, findPairedReceipt, validWriteConsent } from "./chat-target-writes.ts";
import { readTargetMembers } from "./chat-target-members.ts";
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
  rosterKey(): Buffer;
  registry?: Pick<CapabilityRegistry, "check">;
  targets: ChatTargetRepository;
  forward?(): ChatForwardDispatch | undefined;
  audit?: AuditRepository;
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

/** A hash of what identifies an address or a platform's unit, so that neither is kept in the clear beside the secrets. */
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
/** The address as one target keeps it, and the key that tells two targets of one address apart from any other. */
export const addressKeyOf = (platform: string, address: string) => digest(`${platform}\u0000${address}`);

/**
 * Posts to each webhook no faster than its platform takes (BRG-053): the posts of the last span are counted per unit
 * the platform counts on (a Google Chat space; the address itself elsewhere), whichever targets reach it, in this
 * process, and one more waits for the first of them to leave the span.
 */
function postWindows(now: () => number) {
  const sent = new Map<string, number[]>();
  return {
    /** Milliseconds to wait before the next post, or 0 when it may go now, in which case it is counted. */
    take(address: string, webhook: ChatWebhook): number {
      const at = now();
      const unit = digest(`${webhook.platform}\u0000${webhook.unit?.(address) ?? address}`);
      const longest = Math.max(...webhook.limits.windows.map(window => window.seconds)) * 1000;
      const times = (sent.get(unit) ?? []).filter(time => time > at - longest);
      let wait = 0;
      for (const { posts, seconds } of webhook.limits.windows) {
        const inside = times.filter(time => time > at - seconds * 1000);
        if (inside.length >= posts) wait = Math.max(wait, inside[inside.length - posts] + seconds * 1000 - at);
      }
      if (wait === 0) times.push(at);
      sent.set(unit, times);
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
  const writes = chatTargetWrites(chat, privateRoster, row => shownName(displayOf(row)));
  const separateWrites = (row: StoredTarget) => row.connection === "app" && Boolean(platforms.get(row.platform)?.conversations?.pairedText?.binding);
  async function effective(row: StoredTarget) {
    if (!row.write || !row.installation) return row;
    const app = await repository.installation(row.workspace, row.installation);
    return validWriteConsent(row.write, app) ? row : { ...row, write: undefined };
  }
  /** What it can do: what its connector declares now (BRG-003). A webhook only posts. */
  function abilities(row: StoredTarget): TargetAbilities {
    if (row.connection === "webhook") return platforms.webhook(row.platform) ? { ...webhookAbilities } : { ...none };
    const can = platforms.get(row.platform)?.conversations?.can ?? none;
    return separateWrites(row) && row.write?.state === "ready" ? { ...can, post: true, threadReply: true, edit: true } : { ...can };
  }
  const pairsPrivately = (platform: string) => {
    const connector = platforms.get(platform)?.conversations;
    return Boolean(connector?.pairedText || connector?.privateEvents);
  };
  const target = (row: StoredTarget): ChatTarget => ({ id: row.id, platform: row.platform, connection: row.connection, kind: row.kind, display: displayOf(row), can: abilities(row),
    ...(separateWrites(row) && { pairedWritesOnly: true }), ...(row.connection === "app" && pairsPrivately(row.platform) && { privatePairing: true }) });
  function view(row: StoredTarget): AdministeredTarget {
    const webhook = row.connection === "webhook" ? platforms.webhook(row.platform) : undefined;
    const fields = webhook ? [WEBHOOK_ADDRESS, ...webhook.secrets.map(field => field.id)] : Object.keys(row.secrets);
    const sourceScopes = row.connection === "app" ? platforms.get(row.platform)?.conversations?.privateEvents?.scopes : undefined;
    return { ...target(row), ...(separateWrites(row) && { writeStatus: channelWriteStatus(row, now()) }), ...(sourceScopes && { sourceScopes: [...sourceScopes] }), ...(row.installation ? { installation: row.installation } : {}), audience: row.audience,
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
  async function privateRoster(connector: ChatConversations, connection: StoredInstallation, conversation: string,
    authorize: () => Promise<void>, requested: ReadonlySet<string> = new Set()): Promise<Map<string, string> | TargetFailure> {
    const roster = connector.members;
    if (!roster) return "not_allowed";
    const visible = new Map<string, string>(), visited = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await sender.ask(connection, roster.list(conversation, cursor), response => roster.read(response, publicPlatformSettings(connection)),
        authorize, connector.privateEvents && !roster.usesAppBearer ? "privateChannel" : undefined);
      if ("failed" in page) return targetFailureOf(page.failed);
      if ("kind" in page) return "not_allowed";
      for (const user of page.members) if (requested.has(user)) visible.set(user, "");
      for (const person of page.people ?? []) if (requested.has(person.id)) visible.set(person.id, person.name);
      if (!page.next || !connector.privateEvents?.verifyAllMembers && visible.size === requested.size) return visible;
      if (page.next.length > 8_192 || visited.has(page.next)) return "not_allowed";
      visited.add(page.next);
      cursor = page.next;
    } while (cursor);
    return visible;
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
  async function ask<T extends object>(installation: StoredInstallation, request: Parameters<ChatPlatformSender["ask"]>[1], read: (response: PlatformResponse) => T | { failed: Parameters<typeof targetFailureOf>[0] }, profile?: "privateChannel") {
    let result;
    try {
      result = await sender.ask(installation, request, read as never, undefined, profile) as T | { failed: Parameters<typeof targetFailureOf>[0] } | { kind: "unsupported" };
    } catch (error) {
      const why: TargetFailure = error instanceof RetryLater || (error instanceof WorkspaceError && error.code === "rate_limited") ? "rate_limited"
        : error instanceof WorkspaceError && error.code === "precondition_failed" ? "connection_off" : "unreachable";
      throw new WorkspaceError("unavailable", targetFailureReasons[why], { detail: { why }, retryable: why === "rate_limited" });
    }
    if ("kind" in result) throw new WorkspaceError("unsupported", "This platform's app may not read its conversations.");
    if ("failed" in result) {
      const why = targetFailureOf(result.failed);
      const code = why === "not_in_conversation" ? "invalid_input" : why === "missing_permission" ? "precondition_failed" : "unavailable";
      throw new WorkspaceError(code, targetFailureReasons[why], { detail: { why } });
    }
    return result as T;
  }
  /** Who may send: groups named only for groups, or for rules, where they say who may make a rule; each of this organization. */
  async function audienceOf(as: ExecutionContext, audience: TargetAudience | undefined): Promise<TargetAudience> {
    if (!audience) return { who: "everyone" };
    if (audience.who === "groups" && !audience.groups?.length) throw new WorkspaceError("invalid_input", "Name the groups whose members may send to this target.");
    if (audience.who === "everyone" && audience.groups?.length) throw new WorkspaceError("invalid_input", "Groups are named only when the target is for members of groups, or for rules.");
    const groups = [...new Set(audience.groups ?? [])];
    for (const group of groups) {
      if (chat.memberships?.groupExists && !await chat.memberships.groupExists(as.workspace, group)) throw new WorkspaceError("invalid_input", "There is no such group in this organization.");
    }
    return groups.length ? { who: audience.who, groups } : { who: audience.who };
  }
  /** The address as the platform gave it, written as one (`URL.href`), so that one address is one target. */
  function checkedAddress(webhook: ChatWebhook, address: string) {
    const refused = webhook.check(address);
    if (refused) throw new WorkspaceError("invalid_input", refused);
    return new URL(address.trim()).href;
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
      throw new WorkspaceError("conflict", `Another target is shown as "${targetName(displayOf(row))}", or reaches the same conversation or webhook. Give this one a name that tells them apart, or use the one there.`);
    }
  }

  /** Sends a text to a target, as its connection allows, and says why it was not sent (BRG-004). */
  async function send(as: ExecutionContext, row: StoredTarget, text: string, authorize?: () => Promise<void>, pair?: { thread?: string; marker: string }): Promise<TargetSent & { retryAfterMs?: number; remote?: string; accepted?: string }> {
    if (!abilities(row).post || (separateWrites(row) && !pair)) return failure("not_allowed");
    if (row.connection === "webhook") {
      const webhook = platforms.webhook(row.platform);
      const kept = row.secrets[WEBHOOK_ADDRESS];
      if (!webhook || !kept) return failure("connection_off");
      const address = await secrets.read(kept.ref);
      if (!address || webhook.check(address)) return failure("removed");
      const values: Record<string, string> = {};
      for (const field of webhook.secrets) {
        const ref = row.secrets[field.id]?.ref;
        const value = ref ? await secrets.read(ref) : undefined;
        if (value) values[field.id] = value;
      }
      const post = webhook.post(address, text, values, now());
      let response;
      try {
        if (authorize) await authorize();
        const wait = windows.take(address, webhook);
        if (wait > 0) return { ...failure("rate_limited"), retryAfterMs: wait };
        response = await transport({ method: "POST", url: post.url, headers: post.headers, body: post.body, timeoutMs: ATTEMPT_TIMEOUT });
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "forbidden") return failure("not_allowed");
        if (error instanceof RetryLater) return { ...failure("rate_limited"), retryAfterMs: error.afterMs };
        // The transport's words may repeat the address, which is a secret.
        return failure("unreachable");
      }
      const result = webhook.posted(response);
      return !result.sent && result.why === "rate_limited" && response.retryAfterMs !== undefined ? { ...result, retryAfterMs: response.retryAfterMs } : result;
    }
    const installation = row.installation ? await repository.installation(as.workspace, row.installation) : undefined;
    if (!installation || installation.state !== "active" || !row.conversation) return failure("connection_off");
    const paired = platforms.get(row.platform)?.conversations?.pairedText;
    if (pair && !paired) return failure("not_allowed");
    try {
      let thread = pair?.thread;
      if (thread && paired?.thread) {
        const mapped = await sender.ask(installation, paired.thread.get(row.conversation, thread), response => paired.thread!.read(response, row.conversation!, thread!), authorize, "privateChannel");
        if ("kind" in mapped || "failed" in mapped || !mapped.thread) return failure("not_allowed");
        thread = mapped.thread;
      }
      const bound = paired?.binding && pair && authorize ? await writes.access(row, authorize) : undefined;
      if (paired?.binding && !bound) return failure("not_allowed");
      const request = pair && paired ? paired.post(row.conversation, text, pair.marker, thread, bound?.proof.route) : sender.connector(installation).answer({ conversation: row.conversation, text });
      if (request.kind === "unsupported") return failure("unknown");
      if (bound) {
        const reply = await sender.ask(installation, request, response => bound.binding.accepted(response, bound.channel, thread), bound.live);
        return "failed" in reply ? failure(targetFailureOf(reply.failed)) : { ...failure("unknown"), ...("id" in reply && { accepted: reply.id }) };
      }
      const result = await sender.sendNow(installation.id, request, as, undefined, authorize);
      return "failed" in result ? failure(targetFailureOf(result.failed)) : { sent: true, ...(pair && { remote: result.message }) };
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "forbidden") return failure("not_allowed");
      if (error instanceof RetryLater) return { ...failure("rate_limited"), retryAfterMs: error.afterMs };
      if (error instanceof WorkspaceError && error.code === "rate_limited") return failure("rate_limited");
      if (error instanceof WorkspaceError && error.code === "precondition_failed") return failure("connection_off");
      return failure("unreachable");
    }
  }

  async function sendFiles(as: ExecutionContext, row: StoredTarget, text: string, files: ChatForwardFile[], authorize: () => Promise<void>): Promise<TargetSent> {
    const api = platforms.get(row.platform)?.conversations?.files;
    const installation = row.installation && await repository.installation(as.workspace, row.installation);
    if (!api || !installation || !row.conversation || installation.state !== "active") return failure("connection_off");
    const staged: { id: string; title: string }[] = [];
    try {
      for (const file of files) {
        const slot = await sender.ask(installation, api.begin(file.name, file.size), api.slot, authorize);
        if ("kind" in slot) return failure("unknown");
        if ("failed" in slot) return failure(targetFailureOf(slot.failed));
        await authorize();
        const uploaded = await transport({ method: "POST", url: slot.url, headers: { "content-type": "application/octet-stream" }, body: "",
          upload: { size: file.size, sha256: file.sha256, bytes: await file.open(), authorize }, timeoutMs: ATTEMPT_TIMEOUT });
        if (uploaded.status !== 200) return failure(uploaded.status === 429 ? "rate_limited" : "unreachable");
        staged.push({ id: slot.id, title: file.name });
      }
      const live = await repository.installation(as.workspace, installation.id);
      if (!live || live.state !== "active") return failure("connection_off");
      const result = await sender.ask(live, api.complete(row.conversation, staged, text), api.completed, authorize);
      return "kind" in result ? failure("unknown") : "failed" in result ? failure(targetFailureOf(result.failed)) : { sent: true };
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "forbidden") return failure("not_allowed");
      if (error instanceof RetryLater || error instanceof WorkspaceError && error.code === "rate_limited") return failure("rate_limited");
      return failure("unreachable");
    }
  }

  function testText(as: ExecutionContext, row: StoredTarget) {
    const catalog: Record<string, string> = as.localization?.uiLocale === "zh-CN" ? chinese : english;
    return (catalog["identity.platformTarget.test"] ?? english["identity.platformTarget.test"]).replace("{target}", targetName(displayOf(row)));
  }

  /*
   * A send another module queued through the port (BR3): it waits within the platform's rate rather than failing
   * (BRG-053). It is checked again when it runs, as the one who queued it is now (the worker reads their role
   * afresh): an audience narrowed, a member who became a guest, a rule's creator who left, a connection turned off
   * or a webhook found removed stop it, with the reason. A payload without its use is refused: the kind alone
   * never sends.
   */
  tasks.define({ kind: targetSendTask, queue: OUTSIDE_QUEUE, description: "Send a text to a chat target through its webhook or its app.",
    async run(input: Partial<QueuedText>, { context, task, checkpoint, saveCheckpoint }) {
      const { id, use } = input;
      let text = input.text;
      if (typeof id !== "string" || typeof text !== "string" || !isUse(use)) throw new WorkspaceError("invalid_input", "A send to a chat target is queued through CHAT_TARGETS.send, with what it is for.");
      const review = use.review, delivery = use.delivery;
      type PairReceipt = { ids: PlatformMessagePair };
      async function finish(result: TargetSent, pair?: PairReceipt) {
        if (result.sent && pair) await recordPrivatePair(repository, events, context, pair.ids);
        if (review?.rule && delivery && typeof id === "string") await chat.forward?.()?.finished?.(context, id, review, result);
        if (review && delivery && chat.audit) {
          await chat.audit.add({ id: `chat-forward-result:${delivery}`, workspace: context.workspace, at: now(), actor: context.actor, channel: context.channel,
            capability: "chat.message.forward", outcome: result.sent ? "done" : result.why === "not_allowed" ? "forbidden" : "unavailable",
            requestId: context.requestId, correlationId: context.correlationId, operationId: review.operation, taskId: task.id,
            operation: { parent: { workspace: context.workspace, type: "chat.conversation", id: review.conversation },
              resource: { workspace: context.workspace, type: "chat.message", id: review.message }, recipients: [`outside:${id}`],
              ending: result.sent ? "sent" : result.why, forwardedFiles: review.files } }, { ifAbsent: true });
        }
        return result;
      }
      // A webhook has no way to look up a lost answer. After a worker dies in flight, do not post a second copy.
      const prior = checkpoint as { delivery?: string; result?: TargetSent; pair?: PairReceipt; marker?: string; firstAttempt?: number; accepted?: string; search?: NonNullable<StoredTarget["write"]>["search"] } | undefined;
      const interrupted = Boolean(delivery && prior?.delivery === delivery);
      if (interrupted && (prior?.result || !prior?.marker)) return finish(prior?.result ?? failure("unknown"), prior?.pair);
      const row = await targets.get(context.workspace, id);
      if (!row) return finish(failure("removed"));
      if (context.role === "guest" || !mayQueue(context, use) || !await mayUse(context, row, use, groupsOf(context))) return finish(failure("not_allowed"));
      if (!await usable(row)) return finish(failure(row.tested?.why === "removed" ? "removed" : "connection_off"));
      let files: ChatForwardFile[] | undefined;
      let pair: (PrivateChannelAddress & { root?: string }) | undefined;
      let thread: string | undefined;
      let marker: string | undefined;
      const firstAttempt = prior?.firstAttempt ?? now();
      if (delivery) {
        if (use.flow) {
          if (use.purpose !== "flow" || !await chat.forward?.()?.allowFlow?.(context, id, use, text)) return finish(failure("not_allowed"));
        } else {
          if (!review) return finish(failure("not_allowed"));
          const verified = await chat.forward?.()?.resolve(context, id, review);
          if (!verified) return finish(failure("not_allowed"));
          text = verified.text;
          files = verified.files;
          pair = verified.pair;
          if (pair) {
            if (!review.rule || row.connection !== "app" || !platforms.get(row.platform)?.conversations?.pairedText || pair.installation !== row.installation ||
                pair.conversation !== row.conversation || separateWrites(row) && (!pair.writeGrant || pair.writeGrant !== row.write?.nonce)) return finish(failure("not_allowed"));
            if (pair.root) {
              thread = await repository.pairByNative(pair.installation, pair.conversation, review.rule.id, pair.root);
              // Native projection can arrive while the parent acceptance is still committing its exact Slack identity.
              if (!thread) {
                if (task.attempts >= task.maxAttempts) return finish(failure("unknown"));
                throw new RetryLater("The private reply is waiting for its paired parent.", 1000);
              }
            }
          }
        }
        if (pair && !files?.length) marker = interrupted ? prior?.marker : randomUUID();
        if (interrupted && !marker) return finish(failure("unknown"));
        if (!interrupted) await saveCheckpoint({ delivery, ...(marker && { marker, firstAttempt }) });
      }
      // A queued decision can change while credentials, upload slots or files are being prepared.
      const authorize = use.flow ? async () => {
        if (!await chat.forward?.()?.allowFlow?.(context, id, use, text!)) throw new WorkspaceError("forbidden", "The flow or its destination no longer permits this delivery.");
      } : review ? async () => {
        const current = await targets.get(context.workspace, id);
        if (!current || current.updatedAt !== row.updatedAt || !await usable(current)) {
          throw new WorkspaceError("forbidden", "The target no longer permits this delivery.");
        }
        let caller = context;
        // Chat resolves a standing rule as its current creator from the system task's rule identity.
        if (!review.rule) {
          const roles = await chat.memberships?.roles?.(context.workspace, [context.actor.id]);
          const role = roles?.get(context.actor.id);
          if (!role || role === "guest") throw new WorkspaceError("forbidden", "The sender no longer belongs to the organization as a member.");
          caller = { ...context, role };
        }
        const allowed = await chat.forward?.()?.resolve(caller, id, review);
        if (!allowed || allowed.text !== text || allowed.pair?.root !== pair?.root || allowed.pair?.installation !== pair?.installation || allowed.pair?.conversation !== pair?.conversation) throw new WorkspaceError("forbidden", "The source no longer permits this delivery.");
      } : undefined;
      // This known pre-send failure may retry like a rate limit. A lost post must remain ambiguous.
      const confirm = use.flow?.mention && authorize ? async () => {
        try { await authorize(); }
        catch (error) {
          if (isWorkspaceError(error) && ["unavailable", "rate_limited"].includes(error.code)) {
            throw new RetryLater("The source channel could not confirm access.", (error.toBody().retryAfter ?? 1) * 1000);
          }
          throw error;
        }
      } : authorize;
      const pairedApi = marker ? platforms.get(row.platform)?.conversations?.pairedText : undefined;
      const retryUntil = prior?.firstAttempt && pairedApi?.deduplicationMs ? prior.firstAttempt + pairedApi.deduplicationMs - 30_000 : undefined;
      const retryConfirmed = interrupted && retryUntil !== undefined && retryUntil > now();
      const authorizeReplay = retryConfirmed && confirm ? async () => {
        await confirm();
        if (now() >= retryUntil!) throw new WorkspaceError("conflict", "The provider's duplicate protection has expired.");
      } : confirm;
      let result: TargetSent & { retryAfterMs?: number; remote?: string; accepted?: string } = interrupted && !retryConfirmed ? failure("unknown") : files?.length && confirm
        ? await sendFiles(context, row, text, files, confirm) : await send(context, row, text, authorizeReplay, marker ? { marker, thread } : undefined);
      if (marker && pair && confirm && !result.sent && (result.why === "unknown" || result.why === "unreachable")) {
        const lookup = platforms.get(row.platform)?.conversations?.pairedText;
        const installed = await repository.installation(context.workspace, pair.installation);
        if (!lookup || !installed?.botUserId || installed.state !== "active") return finish(failure("connection_off"));
        const bot = installed.botUserId, accepted = result.accepted ?? prior?.accepted;
        if (result.accepted && !interrupted) await saveCheckpoint({ delivery, marker, firstAttempt, accepted });
        try {
          const { history, receipt } = lookup;
          if (history && receipt) {
            const channel = pair.conversation, key = marker;
            const binding = lookup.binding;
            const byId = accepted && binding && await sender.ask(installed, binding.get(channel, accepted),
              response => ({ ok: binding.verifiesReceipt(response, channel, accepted, bot, key) }), confirm, "privateChannel");
            const found = accepted && byId && "ok" in byId && byId.ok ? { message: accepted } : await findPairedReceipt(prior?.search, cursor => sender.ask(installed, history(channel, thread, cursor, key),
              response => receipt(response, bot, key, thread, channel), confirm, lookup.binding ? "privateChannel" : undefined), Boolean(lookup.binding));
            if ("failed" in found) {
              if (found.failed !== "unavailable" && found.failed !== "rate_limited") return finish(failure(targetFailureOf(found.failed)));
            } else if (found.message) {
              await confirm();
              result = { sent: true, remote: found.message };
            } else if (found.search || prior?.search) {
              await saveCheckpoint({ delivery, marker, firstAttempt, accepted, search: found.search });
            }
          }
        } catch (error) {
          if (isWorkspaceError(error) && error.code === "forbidden") return finish(failure("not_allowed"));
          if (!(error instanceof RetryLater) && !(isWorkspaceError(error) && ["unavailable", "rate_limited"].includes(error.code))) throw error;
          if (error instanceof RetryLater && task.attempts < task.maxAttempts) throw error;
        }
        // A provider may index the original marker later, or accept the same key again inside its deduplication window.
        const canRetry = lookup.history && lookup.receipt || lookup.deduplicationMs && (!interrupted || retryConfirmed);
        if (!result.sent && canRetry && task.attempts < task.maxAttempts) throw new RetryLater("Waiting for the paired post receipt.", 1000);
      }
      if (!result.sent && result.why === "rate_limited") {
        if (delivery && !interrupted) await saveCheckpoint({});
        throw new RetryLater(result.reason, result.retryAfterMs ?? 1000);
      }
      const receipt: TargetSent = result.sent ? { sent: true } : { sent: false, why: result.why, reason: result.reason };
      let accepted: PairReceipt | undefined;
      if (result.sent && pair && review?.rule) {
        if (!result.remote || !pairedApi?.acceptsMessage(result.remote, pair.conversation)) return finish(failure("unknown"));
        accepted = { ids: { installation: pair.installation, conversation: pair.conversation, rule: review.rule.id,
          outside: result.remote, native: review.message } };
      }
      if (delivery) await saveCheckpoint({ delivery, result: receipt, ...(accepted && { pair: accepted }) });
      return finish(receipt, accepted);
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
    admin(ops.list, async (_input, as) => Promise.all((await targets.list(as.workspace)).map(async row => view(await effective(row))))),
    admin<{ id: string }>(ops.get, async (input, as) => view(await effective(await existing(targets, as, input.id)))),
    admin<{ platform: string; connection: "webhook" | "app"; address?: string; secrets?: Record<string, string>; installation?: string; link?: string;
      conversationId?: string; conversation?: string; workspace?: string; audience?: TargetAudience }>(ops.create, async (input, as) => {
      const at = now();
      const row: StoredTarget = { id: randomUUID(), workspace: as.workspace, platform: input.platform, connection: input.connection, kind: "conversation",
        name: input.conversation?.trim() ?? "", ...(input.workspace?.trim() ? { workspaceName: input.workspace.trim() } : {}), secrets: {},
        audience: await audienceOf(as, input.audience), createdBy: as.actor.id, createdAt: at, updatedAt: at };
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
        row.addressKey = addressKeyOf(row.platform, entered[WEBHOOK_ADDRESS]);
      } else {
        if (input.address !== undefined || input.secrets !== undefined) throw new WorkspaceError("invalid_input", "An app's target keeps no address or secret: the installation sends.");
        if (!input.installation) throw new WorkspaceError("invalid_input", "Choose the installation whose app reaches the conversation.");
        const { row: installation, conversations } = await installationOf(as, input.installation);
        if (installation.platform !== input.platform) throw new WorkspaceError("invalid_input", "The installation is of another platform.");
        if ((input.link === undefined) === (input.conversationId === undefined)) throw new WorkspaceError("invalid_input", "Paste a link to the conversation, or choose it by name.");
        let linkedWorkspace: string | undefined;
        const elsewhere = () => new WorkspaceError("invalid_input", `This conversation is in another ${conversations.name} workspace than the app's installation.`);
        let conversation = input.conversationId;
        if (input.link !== undefined) {
          const link = conversations.link(input.link);
          if (!link) throw new WorkspaceError("invalid_input", `This is not a link to a ${conversations.name} conversation the app can reach. Copy the conversation's link on ${conversations.name}, or find it by name.`);
          if (link.workspace !== undefined && !inAppWorkspace(conversations, installation, link.workspace)) throw elsewhere();
          linkedWorkspace = link.workspace;
          conversation = link.conversation;
        }
        if (!conversation || !conversations.accepts(conversation)) throw new WorkspaceError("invalid_input", `This is not a ${conversations.name} conversation a target can be: choose a channel or a group.`);
        // Nothing the link or the caller says is believed: the app reads the conversation, and the platform says where it is.
        const privateReader = conversations.privateEvents && !conversations.can.post;
        if (privateReader && !installation.privateChannelMessages) throw new WorkspaceError("precondition_failed", "Enable private channel reads for this installation first.");
        if (conversations.privateEvents?.workspace && !inAppWorkspace(conversations, installation, conversations.privateEvents.workspace.of(conversation))) throw elsewhere();
        const described = await ask(installation, conversations.describe(conversation), response => conversations.described(response, conversation), privateReader ? "privateChannel" : undefined);
        if (!inAppWorkspace(conversations, installation, described.workspace) || (linkedWorkspace && described.workspace && linkedWorkspace !== described.workspace)) throw elsewhere();
        if (described.sharedOutside) throw new WorkspaceError("invalid_input", `This conversation is shared with another company (${conversations.name === "Slack" ? "Slack Connect" : "an outside organization"}), which is never a target. Choose one of your own workspace.`);
        row.installation = installation.id;
        row.conversation = conversation;
        if (!row.name) row.name = described.name;
      }
      return targets.atomically(async store => {
        await keep(row, entered);
        await save(store, row, true);
        await changed(as, row, "created");
        return view(row);
      });
    }),
    admin<{ id: string; address?: string; secrets?: Record<string, string>; conversation?: string; workspace?: string; audience?: TargetAudience }>(ops.update, async (input, as) => {
      // The groups are the organization's to say, read before the targets' own transaction.
      const audience = input.audience === undefined ? undefined : await audienceOf(as, input.audience);
      return targets.atomically(async store => {
        const row = await existing(store, as, input.id);
        let entered: Record<string, string> = {};
        if (input.address !== undefined || input.secrets !== undefined) {
          const webhook = row.connection === "webhook" ? platforms.webhook(row.platform) : undefined;
          if (!webhook) throw new WorkspaceError("invalid_input", "Only a webhook keeps an address and secrets.");
          entered = { ...(input.address !== undefined ? { [WEBHOOK_ADDRESS]: checkedAddress(webhook, input.address) } : {}), ...checkedSecrets(webhook, input.secrets) };
          if (entered[WEBHOOK_ADDRESS]) row.addressKey = addressKeyOf(row.platform, entered[WEBHOOK_ADDRESS]);
        }
        if (input.conversation !== undefined) row.name = input.conversation.trim();
        if (!row.name) throw new WorkspaceError("invalid_input", "Name the conversation.");
        if (input.workspace !== undefined) row.workspaceName = input.workspace.trim() || undefined;
        if (audience) row.audience = audience;
        await keep(row, entered);
        // A new address is another conversation, perhaps: what the last test said no longer holds.
        if (entered[WEBHOOK_ADDRESS]) row.tested = undefined;
        row.updatedAt = Math.max(now(), row.updatedAt + 1);
        await save(store, row, false);
        await changed(as, row, "updated");
        return view(row);
      });
    }),
    admin<{ id: string }>(ops.remove, (input, as) => targets.atomically(async store => {
      const row = await store.get(as.workspace, input.id);
      if (!row) return { removed: false };
      await store.remove(as.workspace, row.id);
      for (const { ref } of Object.values(row.secrets)) await secrets.write("", ref);
      await changed(as, row, "removed");
      return { removed: true };
    })),
    admin<{ id: string; action: "begin" | "check" | "disable" }>(ops.pairedWrite, async (input, as) => {
      const row = await existing(targets, as, input.id);
      const authorize = async () => {
        if (as.delegation) {
          const caller = await chat.identity.delegation?.(as.delegation.grant, as.actor, as.delegation.trust);
          if (caller?.workspace?.id === as.workspace && caller.scopes.includes("write") && caller.via?.administer &&
              (administers(caller.workspace.role) || caller.scopes.includes("admin"))) return;
        } else if (as.actor.kind === "person") {
          const roles = await chat.memberships?.of(as.actor.id);
          const role = roles?.find(org => org.id === as.workspace)?.role;
          if (administers(role) || role && as.scopes.includes("admin") && await chat.identity.isDeploymentAdministrator?.(as.actor.id)) return;
          if (!roles) {
            const local = await chat.identity.identify();
            if (local?.user.id === as.actor.id && local.workspace?.id === as.workspace && administers(local.workspace.role)) return;
          }
        }
        throw new WorkspaceError("forbidden", "Managing this Bot route requires current administrative authority in this organization.");
      };
      const status = await writes.change(await effective(row), input.action, testText(as, row), authorize);
      const current = await existing(targets, as, input.id);
      if (current.updatedAt !== row.updatedAt) await changed(as, current, "updated");
      return status;
    }),
    admin<{ id: string }>(ops.sourceCheck, async (input, as) => {
      const target = await existing(targets, as, input.id);
      const app = target.installation && await repository.installation(as.workspace, target.installation);
      const connector = platforms.get(target.platform)?.conversations, source = connector?.privateEvents, channel = target.conversation;
      if (!app || app.state !== "active" || !app.privateChannelMessages || !connector || !source || !channel) return { ready: false, why: "connection_off" };
      const authorized = async () => {
        const live = await repository.installation(as.workspace, app.id);
        if (!live?.privateChannelMessages || live.updatedAt !== app.updatedAt || !(await targets.get(as.workspace, target.id))) {
          throw new WorkspaceError("forbidden", "The source settings changed.");
        }
      };
      try {
        const space = await sender.ask(app, connector.describe(channel), response => connector.described(response, channel), authorized, "privateChannel");
        if ("failed" in space) return { ready: false, why: targetFailureOf(space.failed) };
        if ("kind" in space || space.privateChannel !== channel || !space.workspace || !inAppWorkspace(connector, app, space.workspace)) return { ready: false, why: "not_allowed" };
        if (connector.members) {
          const members = await privateRoster(connector, app, channel, authorized);
          if (typeof members === "string") return { ready: false, why: members };
        }
        const end = now();
        const result = await sender.ask(app, source.list(channel, end - 1, end), response => source.read(response, channel, app.installation, publicPlatformSettings(app), { start: end - 1, end }), authorized, "privateChannel");
        if ("failed" in result) return { ready: false, why: targetFailureOf(result.failed) };
        return "kind" in result ? { ready: false, why: "not_allowed" } : { ready: true };
      } catch (error) {
        if (error instanceof RetryLater || isWorkspaceError(error) && error.code === "rate_limited") return { ready: false, why: "rate_limited" };
        if (isWorkspaceError(error)) return { ready: false, why: error.code === "forbidden" ? "not_allowed" : "unreachable" };
        throw error;
      }
    }),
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

  /** Whether a target may be offered now: its connection is registered and on, and a webhook not found removed at its last test. */
  async function usable(row: StoredTarget, source = false, allowIncoming = false) {
    const can = abilities(await effective(row));
    const incoming = !source && !can.post && allowIncoming && row.connection === "app" && platforms.get(row.platform)?.conversations?.privateEvents;
    if (!(source ? can.mentions : can.post || incoming)) return false;
    if (row.connection === "webhook") {
      return Boolean(platforms.webhook(row.platform) && row.secrets[WEBHOOK_ADDRESS]) && !(row.tested && !row.tested.sent && row.tested.why === "removed");
    }
    if (!platforms.get(row.platform)?.conversations || !row.installation) return false;
    const app = await repository.installation(row.workspace, row.installation);
    return app?.state === "active" && (!incoming || app.privateChannelMessages === true);
  }
  /**
   * Who may send to a target for a use (BRG-006): never a guest; a target for groups only their members; a target kept
   * for rules only a conversation's rule, never a forward or a flow, and only a rule whose creator is in its rule
   * audience (its groups, every member where it names none). A person is checked as themselves: that is how a rule is
   * made, by someone who also manages the source conversation, which Chat checks. A rule's sends run as the rule's
   * own system actor (`ruleActor`) and are checked against its creator as they are now: an active member, not a
   * guest, in the audience. No other system actor sends. Which targets a conversation may reach (BRG-034) is the
   * organization's policy of BR7, and where a bridged message may go (BRG-014) waits for the sync of BR9: neither
   * narrows anything yet.
   */
  async function mayUse(context: ExecutionContext, row: StoredTarget, use: ChatTargetUse, groups: () => Promise<string[]>) {
    if (separateWrites(row) && use.purpose !== "rule") return false;
    const standing = use.purpose === "flow" && use.ruleFlowTarget?.target === row.id ? use.ruleFlowTarget : undefined;
    if (row.audience.who === "rules" && use.purpose !== "rule" && !standing) return false;
    let member = groups;
    if (context.actor.kind === "system") {
      if (use.purpose !== "rule" || !use.rule || context.actor.id !== ruleActorId(use.rule.id)) return false;
      const creator = use.rule.creator;
      const role = (await chat.memberships?.roles?.(context.workspace, [creator]))?.get(creator);
      if (!role || role === "guest") return false;
      member = () => chat.memberships?.groupsOf(context.workspace, creator) ?? Promise.resolve([]);
    } else if (context.role === "guest") return false;
    else if (standing && row.audience.who === "rules") {
      const creator = standing.creator;
      const role = (await chat.memberships?.roles?.(context.workspace, [creator]))?.get(creator);
      if (!role || role === "guest") return false;
      member = () => chat.memberships?.groupsOf(context.workspace, creator) ?? Promise.resolve([]);
    }
    if (row.audience.who === "everyone" || (row.audience.who === "rules" && !row.audience.groups?.length)) return true;
    const mine = await member();
    return Boolean(row.audience.groups?.some(group => mine.includes(group)));
  }
  function groupsOf(context: ExecutionContext) {
    let groups: Promise<string[]> | undefined;
    return () => groups ??= chat.memberships?.groupsOf(context.workspace, context.actor.id) ?? Promise.resolve([]);
  }
  /** What sends: a person for a forward or a flow, and a rule's own actor for a rule (BRG-006). */
  const mayQueue = (context: ExecutionContext, use: ChatTargetUse) => context.role !== "guest"
    && (!use.ruleFlowTarget || (use.purpose === "flow" && Boolean(use.flow?.event && use.delivery)))
    && (use.purpose === "rule" ? context.actor.kind === "system" && use.rule !== undefined && context.actor.id === ruleActorId(use.rule.id) : context.actor.kind !== "system");

  const routeOf = (row: StoredTarget) => digest(JSON.stringify([row.platform, row.connection, row.installation, row.conversation, row.addressKey]));

  async function privateSelection(context: ExecutionContext, id: string, route: string, expectedRevision?: number) {
    if (context.actor.kind !== "person" || context.role === "guest") return;
    const role = (await chat.memberships?.roles?.(context.workspace, [context.actor.id]))?.get(context.actor.id);
    if (!role || role === "guest") return;
    const target = await targets.get(context.workspace, id);
    if (!target || !pairsPrivately(target.platform) || target.connection !== "app" || !target.installation || !target.conversation ||
        routeOf(target) !== route || !await mayUse({ ...context, role }, target, { purpose: "rule" }, groupsOf(context))) return;
    const connection = await repository.installation(context.workspace, target.installation);
    if (!connection?.privateChannelMessages || expectedRevision !== undefined && connection.updatedAt !== expectedRevision || connection.state !== "active" || connection.platform !== target.platform) return;
    return { connection, conversation: target.conversation, writeGrant: target.write?.state === "ready" && validWriteConsent(target.write, connection) ? target.write.nonce : undefined };
  }

  /** The outside places a person may send to (CHAT_TARGETS), by name alone (BRG-005). */
  const port: ChatTargets = {
    async privateChannelGrant(context, id, route) {
      const selected = await privateSelection(context, id, route);
      if (selected?.connection.privateChannelSince === undefined) return;
      return { installation: selected.connection.id, conversation: selected.conversation, since: selected.connection.privateChannelSince };
    },
    async pairedParent(workspace, address, rule, native) {
      if (!await repository.installation(workspace, address.installation)) return;
      return repository.pairByNative(address.installation, address.conversation, rule, native);
    },
    async revisePrivate(context, id, route, address, revision, authorizeSource) {
      const channel = address.conversation;
      const installation = await repository.installation(context.workspace, address.installation);
      const conversations = installation && platforms.get(installation.platform)?.conversations;
      const api = conversations?.pairedText;
      if (!installation || !api || !installation.privateChannelMessages || !installation.privateChannelSince ||
          revision.at <= installation.privateChannelSince || installation.state !== "active") return;
      const remote = await repository.pairByNative(installation.id, channel, revision.rule, revision.native);
      if (!remote) return;
      const platform = installation.platform;
      const name = conversations?.name ?? platform;
      const confirm = async () => {
        const live = await port.privateChannel!(context, id, route, authorizeSource, { installationRevision: installation.updatedAt });
        if (live?.installation !== address.installation || live.conversation !== channel ||
            await repository.pairByNative(installation.id, channel, revision.rule, revision.native) !== remote)
          throw new WorkspaceError("forbidden", "The private message pairing changed.");
      };
      let bound;
      if (api.binding) {
        const row = await targets.get(context.workspace, id);
        if (!row || !address.writeGrant || row.write?.nonce !== address.writeGrant) throw new WorkspaceError("forbidden", "This rule's Bot send grant was withdrawn.");
        bound = await writes.access(row, confirm);
        const own = await sender.ask(installation, api.binding.get(channel, remote),
          response => ({ state: api.binding!.owned(response, channel, remote, bound!.bot) }), bound.live, "privateChannel");
        if ("state" in own && own.state === "deleted" && revision.text === undefined) return { sent: true, platform, platformName: name };
        if (!("state" in own) || own.state !== "own") throw new WorkspaceError("forbidden", "The channel could not confirm this bot authored the original.");
      }
      const result = await sender.ask(installation, api.revise(channel, remote, revision.text, bound?.proof.route),
        answer => api.revised(answer, channel, remote, revision.text === undefined), bound?.live ?? confirm);
      if ("kind" in result) throw new WorkspaceError("unsupported", "The platform cannot revise paired messages.");
      if ("failed" in result) {
        if (["not_in_conversation", "missing_permission", "revoked"].includes(result.failed)) throw new WorkspaceError("forbidden", "The platform no longer permits this revision.");
        throw new WorkspaceError("unavailable", "The platform did not confirm the paired message revision.");
      }
      if (!result.sent) return { sent: false, platform, platformName: name, ...(result.reason ? { reason: result.reason } : {}) };
      const receipt = "paired-revision:" + digest(JSON.stringify([installation.id, channel, revision.rule, revision.native, revision.event]));
      await chat.audit?.add({ id: receipt, workspace: context.workspace, at: now(), channel: "automation", requestId: context.requestId,
        actor: { kind: "system", id: ruleActorId(revision.rule), name: "Automatic forwarding" }, outcome: "done",
        capability: revision.text === undefined ? "chat.message.remove" : "chat.message.edit", operationId: receipt,
        operation: { resource: { workspace: context.workspace, type: "chat.message", id: revision.native },
          onBehalfOf: context.actor.id, recipients: [`outside:${id}`], ending: "sent" } }, { ifAbsent: true });
      return { sent: true, platform, platformName: name };
    },
    async privateChannel(context, id, route, authorizeSource, post) {
      const selection = () => privateSelection(context, id, route, post?.installationRevision);
      const chosen = await selection();
      const connector = chosen && platforms.get(chosen.connection.platform)?.conversations;
      if (!chosen || !connector || !(connector.privateSpeaker || connector.privateRosterNames)) return;
      const { connection, conversation } = chosen;
      async function authorize() {
        await authorizeSource();
        const live = await selection();
        if (!live || live.connection.id !== connection.id || live.connection.updatedAt !== connection.updatedAt || live.conversation !== conversation)
          throw new WorkspaceError("forbidden", "The private channel is no longer authorized.");
      }
      async function sameChannel() {
        const info = await sender.ask(connection, connector!.describe(conversation), response => connector!.described(response, conversation), authorize, connector!.privateEvents ? "privateChannel" : undefined);
        return !("failed" in info || "kind" in info) && info.privateChannel === conversation &&
          (info.privateTenant ? info.privateTenant === connection.tenant : info.workspace !== undefined && inAppWorkspace(connector!, connection, info.workspace));
      }
      if (!await sameChannel()) return;
      const address = { installation: connection.id, conversation, ...(chosen.writeGrant && { writeGrant: chosen.writeGrant }) };
      if (post?.speaker === undefined) {
        if (connector.privateEvents?.verifyAllMembers && typeof await privateRoster(connector, connection, conversation, authorize) === "string") return;
        await authorize();
        return address;
      }
      const { speaker } = post;
      let text = post.text;
      const people = connector.privateSpeaker, roster = connector.members, access = connector.mentionAccess;
      if (!roster && !access) return;
      const currentText = connector.privateEvents?.currentText;
      if (post.message && currentText) {
        const id = post.message;
        const answer = await sender.ask(connection, currentText.get(conversation, id), response => currentText.read(response, conversation, id, speaker, publicPlatformSettings(connection)), authorize, "privateChannel");
        if ("failed" in answer || "kind" in answer || answer.text === undefined || answer.text.length > post.textLimit) return;
        text = answer.text;
      }
      const references = people?.personReferences?.(text) ?? roster?.personReferences?.(text) ?? [];
      const requested = new Set([speaker, ...references.map(ref => ref.user)]);
      const visiblePeople = async () => {
        if (roster) {
          const result = await privateRoster(connector, connection, conversation, authorize, requested);
          return typeof result === "string" ? undefined : result;
        }
        const visible = new Map<string, string>();
        if (access) {
          for (const user of requested) {
            const membership = await sender.ask(connection, access.member(conversation, user), access.checked, authorize);
            if (!("failed" in membership || "kind" in membership) && membership.visible) visible.set(user, "");
          }
        }
        return visible;
      };
      const visible = await visiblePeople();
      if (!visible?.has(speaker)) return;
      const names = new Map(visible);
      if (people) for (const user of visible.keys()) {
        const profile = await sender.ask(connection, people.get(user), response => people.read(response, user, connection.installation), authorize);
        if (!("failed" in profile) && !("kind" in profile)) names.set(user, profile.name);
      }
      const name = names.get(speaker);
      if (!name) return;
      // Membership may change during profile lookup. Recheck before putting a name in the message.
      const current = await visiblePeople();
      if (!current?.has(speaker) || connector.privateRosterNames && current.get(speaker) !== name || !await sameChannel()) return;
      await authorize();
      if (!references.length) return { ...address, name, text };
      const hidden = "@\u2026";
      // Reserve the whole source prose and one neutral label per reference before expanding any names.
      let remaining = post.textLimit - text.length + references.reduce((space, ref) => space + ref.end - ref.start - hidden.length, 0);
      let rendered = "", start = 0;
      for (const ref of references) {
        const mentioned = current.has(ref.user) ? names.get(ref.user) : undefined;
        const named = mentioned ? "@" + mentioned : hidden;
        const extra = named.length - hidden.length;
        const label = extra <= remaining ? named : hidden;
        remaining -= label.length - hidden.length;
        rendered += text.slice(start, ref.start) + label;
        start = ref.end;
      }
      return { ...address, name, text: rendered + text.slice(start) };
    },
    async ruleMembers(context, id, route, after, authorizeSource) {
      async function select() {
        if (context.actor.kind !== "person" || context.role === "guest") return;
        const role = (await chat.memberships?.roles?.(context.workspace, [context.actor.id]))?.get(context.actor.id);
        if (!role || role === "guest") return;
        const row = await targets.get(context.workspace, id);
        if (!row || row.connection !== "app" || !row.installation || !row.conversation || routeOf(row) !== route ||
            !await mayUse({ ...context, role }, row, { purpose: "rule" }, groupsOf(context))) return;
        const connection = await repository.installation(context.workspace, row.installation);
        const connector = platforms.get(row.platform)?.conversations;
        if (connection?.state !== "active" || connection.platform !== row.platform || !connector?.members) return;
        return { connection, conversation: row.conversation, connector };
      }
      return readTargetMembers(chat, context, id, route, after, select, authorizeSource);
    },
    fits(target, text) {
      const connector = target.connection === "webhook" ? platforms.webhook(target.platform) : platforms.get(target.platform)?.conversations;
      // App connectors that send the complete payload and report a refusal need no truncation-specific preflight.
      return connector?.fits?.(text) ?? (connector !== undefined && target.connection !== "webhook");
    },
    shortenPaired(target, text, source) {
      if (target.connection === "app") return platforms.get(target.platform)?.conversations?.pairedText?.shorten?.(text, source);
    },
    async ruleRefusal(context, id, use) {
      if (use.purpose !== "rule" || !mayQueue(context, use)) return "policy";
      const row = await targets.get(context.workspace, id);
      if (!row) return "targetRemoved";
      if (!await mayUse(context, row, use, groupsOf(context))) return "policy";
      if (!await usable(row)) return row.tested?.why === "removed" ? "targetRemoved" : "connectionOff";
      return undefined;
    },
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
        if (await mayUse(context, row, query, groups) && await usable(row, false, query.purpose === "rule" && context.actor.kind === "person")) found.push(target(await effective(row)));
      }
      return found;
    },
    async people() {
      return [];
    },
    get: (context: ExecutionContext, ids: string[], use: ChatTargetUse) => allowed(context, ids, use),
    async send(context: ExecutionContext, ids: string[], text: string, use: ChatTargetUse) {
      if (!isUse(use)) throw new WorkspaceError("invalid_input", "Say what the text is sent for.");
      if (!mayQueue(context, use)) {
        throw new WorkspaceError("forbidden", context.role === "guest" ? "Guests can't send outside the workspace."
          : use.purpose === "rule" ? "A rule sends as the rule itself." : "Only a person forwards a message or sends a flow's message.");
      }
      const queued: QueuedSend[] = [];
      for (const found of await allowed(context, ids, use)) {
        const payload: QueuedText = { id: found.id, text: use.review ? "" : text, use: { purpose: use.purpose, ...(use.from ? { from: use.from } : {}), ...(use.message ? { message: use.message } : {}), ...(use.rule ? { rule: { id: use.rule.id, creator: use.rule.creator } } : {}), ...(use.delivery ? { delivery: use.delivery, ...(use.review && { review: use.review }), ...(use.flow && { flow: use.flow }), ...(use.ruleFlowTarget && { ruleFlowTarget: use.ruleFlowTarget }) } : {}) } };
        queued.push({ target: found.id, task: (await tasks.enqueue(targetSendTask, payload, context, use.delivery ? { idempotencyKey: `${use.flow ? "flow-message" : "forward"}:${use.delivery}` } : {})).id });
      }
      return queued;
    },
  };
  async function allowed(context: ExecutionContext, ids: string[], use: ChatTargetUse, source = false) {
    if (context.role === "guest") return [];
    const groups = groupsOf(context);
    const found: (ChatTarget & { routingVersion: string })[] = [];
    for (const id of new Set(ids)) {
      const row = await targets.get(context.workspace, id);
      if (row && await mayUse(context, row, use, groups) && await usable(row, source, use.purpose === "rule" && context.actor.kind === "person")) {
        // Administrators may replace a webhook under the same public name and target id. Bind a preview to its actual route.
        const routingVersion = routeOf(row);
        found.push({ ...target(await effective(row)), routingVersion });
      }
    }
    return found;
  }

  capabilities.push(...mentionSourceCapabilities(chat, (as, ids) => allowed(as, ids, { purpose: "flow" }, true)));
  return { capabilities, port, send, captureWrite: writes.capture };
}

export type ChatTargetService = ReturnType<typeof chatTargets>;

/** What a queued send carries: the target, the text and what it is for, which is checked again when it runs. */
interface QueuedText { id: string; text: string; use: ChatTargetUse }

function isUse(use: unknown): use is ChatTargetUse {
  if (typeof use !== "object" || use === null) return false;
  const { purpose, rule } = use as ChatTargetUse;
  if (!recipientPurposes.includes(purpose)) return false;
  return rule === undefined || (typeof rule === "object" && rule !== null && typeof rule.id === "string" && typeof rule.creator === "string");
}
