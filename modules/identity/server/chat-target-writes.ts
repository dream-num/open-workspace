import { randomUUID } from "node:crypto";
import type { ChannelWriteProof, ChatConversations, TargetFailure, TargetWriteStatus } from "@open-workspace/core/chat-platform-targets";
import type { PlatformFailure } from "@open-workspace/core/chat-platform";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { RetryLater } from "@open-workspace/server-core/tasks";
import type { ChatTargetServices } from "./chat-targets.ts";
import { inAppWorkspace, type StoredInstallation } from "./chat-platform-repository.ts";
import type { StoredTarget, StoredWriteBinding } from "./chat-targets-repository.ts";

type Roster = (connector: ChatConversations, app: StoredInstallation, channel: string, authorize: () => Promise<void>,
  requested: ReadonlySet<string>) => Promise<Map<string, string> | TargetFailure>;
const lifetime = 15 * 60_000;
const denied = () => new WorkspaceError("forbidden", "The private channel, its Bot route or its sending permission changed.");

export function validWriteConsent(write: StoredWriteBinding, app?: StoredInstallation) {
  return Boolean(app?.botUserId && app.state === "active" && app.privateChannelMessages &&
    app.privateChannelSince === write.consent && app.botUserId === write.bot);
}

type ReceiptSearch = NonNullable<StoredWriteBinding["search"]>;
type ReceiptPage = { message?: string; next?: string } | PlatformFailure | { kind: "unsupported" };
/** Bounded reads can resume their exact collection on another worker or the next press of Check. */
export async function findPairedReceipt(previous: ReceiptSearch | undefined, read: (cursor?: string) => Promise<ReceiptPage>, unique: boolean):
Promise<{ message?: string; search?: ReceiptSearch } | PlatformFailure> {
  let cursor = previous?.cursor, candidate = previous?.candidate;
  const seen = new Set(cursor ? [cursor] : []);
  for (let page = 0; page < 10; page++) {
    const answer = await read(cursor);
    if ("kind" in answer) return { failed: "unknown" };
    if ("failed" in answer) return answer;
    if (answer.message) {
      if (!unique) return { message: answer.message };
      if (candidate && candidate !== answer.message) return { failed: "unknown" };
      candidate = answer.message;
    }
    if (!answer.next) return candidate ? { message: candidate } : {};
    if (answer.next.length > 8192 || seen.has(answer.next)) return { failed: "unknown" };
    cursor = answer.next;
    seen.add(cursor);
  }
  return { search: { cursor: cursor!, ...(candidate && { candidate }) } };
}

export function channelWriteStatus(target: StoredTarget, now: number): TargetWriteStatus {
  const write = target.write;
  if (!write) return { state: "off" };
  if (write.state !== "waiting") return { state: write.state };
  if (write.createdAt + lifetime <= now) return { state: "expired" };
  return { state: write.proof ? "received" : "waiting", challenge: "OWS pair " + target.id + " " + write.nonce };
}

export function chatTargetWrites(chat: ChatTargetServices, privateRoster: Roster, shown: (row: StoredTarget) => string) {
  const { targets, repository, platforms, sender, now } = chat;
  const adapter = (row: StoredTarget) => row.connection === "app" && row.installation && row.conversation
    ? platforms.get(row.platform)?.conversations : undefined;

  async function modify(target: StoredTarget, change: (current: StoredTarget) => StoredWriteBinding | undefined, authorize?: () => Promise<void>) {
    return targets.atomically(async store => {
      const current = await store.get(target.workspace, target.id);
      if (!current) throw denied();
      if (authorize) {
        if (chat.memberships?.withTransactionReads) await chat.memberships.withTransactionReads(authorize);
        else await authorize();
      }
      const saved = change(current);
      if (saved === current.write) return current;
      current.write = saved;
      current.updatedAt = Math.max(now(), current.updatedAt + 1);
      if (!await store.update(current, shown(current))) throw denied();
      return current;
    });
  }

  async function capture(app: StoredInstallation, proof: ChannelWriteProof) {
    const row = await targets.get(app.workspace, proof.target), write = row?.write;
    if (!row?.conversation || row.installation !== app.id || !write || !app.privateChannelMessages ||
        !validWriteConsent(write, app) || write.nonce !== proof.nonce || write.state !== "waiting" ||
        proof.at < write.createdAt || proof.at > now() + 300_000 || now() >= write.createdAt + lifetime ||
        !adapter(row)?.pairedText?.binding?.matches(row.conversation, proof)) return;
    await modify(row, current => current.write?.nonce === write.nonce && current.write.state === "waiting" &&
      (!current.write.proof || current.write.proof.message !== proof.message) ? { ...current.write, proof } : current.write);
  }

  async function access(row: StoredTarget, authorize: () => Promise<void>, requireReady = true) {
    const api = adapter(row), paired = api?.pairedText, binding = paired?.binding, write = row.write, channel = row.conversation;
    if (!api || !paired || !binding || !write?.proof || !channel || !row.installation || (requireReady && write.state !== "ready")) throw denied();
    const app = await repository.installation(row.workspace, row.installation);
    if (!app?.botUserId || !validWriteConsent(write, app) ||
        !binding.matches(channel, write.proof)) throw denied();
    const proof = write.proof, bot = app.botUserId;
    const live = async () => {
      await authorize();
      const current = await targets.get(row.workspace, row.id);
      const installation = await repository.installation(row.workspace, app.id);
      if (!current?.write || current.write.nonce !== write.nonce || current.write.proof?.route !== proof.route ||
          current.write.proof.message !== proof.message || (requireReady && current.write.state !== "ready") ||
          !validWriteConsent(write, installation)) throw denied();
    };
    await live();
    const info = await sender.ask(app, api.describe(channel), response => api.described(response, channel), live, "privateChannel");
    if ("kind" in info || "failed" in info || info.privateChannel !== channel || !info.workspace || !inAppWorkspace(api, app, info.workspace)) throw denied();
    const roster = await privateRoster(api, app, channel, live, requireReady ? new Set() : new Set([proof.user]));
    if (typeof roster === "string" || (!requireReady && !roster.has(proof.user))) throw denied();
    await live();
    return { app, bot, paired, binding, proof, channel, live };
  }

  async function change(row: StoredTarget, action: "begin" | "check" | "disable", testText: string, authorize: () => Promise<void>) {
    if (!adapter(row)?.pairedText?.binding) throw new WorkspaceError("unsupported", "This target has no separately configurable Bot sending route.");
    await authorize();
    if (action === "disable") return channelWriteStatus(await modify(row, () => undefined, authorize), now());
    if (action === "begin") {
      const app = await repository.installation(row.workspace, row.installation!);
      if (!app?.botUserId || app.state !== "active" || !app.privateChannelMessages || app.privateChannelSince === undefined) throw denied();
      const current = await modify(row, target => {
        const prior = target.write;
        if (prior && validWriteConsent(prior, app) && channelWriteStatus(target, now()).state !== "expired") return prior;
        return { state: "waiting", nonce: randomUUID(), bot: app.botUserId!, createdAt: now(), consent: app.privateChannelSince! };
      }, authorize);
      return channelWriteStatus(current, now());
    }
    const write = row.write;
    if (!write?.proof || channelWriteStatus(row, now()).state === "expired") return channelWriteStatus(row, now());
    const { app, bot, paired, binding, proof, channel, live } = await access(row, authorize, write.state === "ready");
    if (write.state === "ready") return channelWriteStatus(row, now());
    const proven = await sender.ask(app, binding.get(channel, proof.message),
      response => ({ ok: binding.proved(response, channel, proof, bot) }), live, "privateChannel");
    if (!("ok" in proven) || !proven.ok) throw denied();
    let first = false;
    const claimed = await modify(row, target => {
      const current = target.write;
      if (!current || current.nonce !== write.nonce || current.proof?.message !== proof.message || current.proof.route !== proof.route) throw denied();
      if (current.state !== "waiting") return current;
      if (now() >= current.createdAt + lifetime) throw denied();
      first = true;
      return { ...current, marker: randomUUID(), state: "checking" };
    }, authorize);
    const marker = claimed.write!.marker!;
    let accepted = claimed.write!.accepted;
    if (first) {
      try {
        const posted = await sender.ask(app, paired.post(channel, testText, marker, undefined, proof.route),
          response => binding.accepted(response, channel), live);
        if ("id" in posted && posted.id) {
          accepted = posted.id;
          await modify(row, target => target.write?.marker === marker && target.write.state === "checking" ?
            { ...target.write, accepted } : target.write);
        }
        if ("failed" in posted && ["not_in_conversation", "missing_permission", "revoked"].includes(posted.failed)) throw denied();
      } catch (error) {
        if (error instanceof RetryLater || isWorkspaceError(error) && ["forbidden", "rate_limited"].includes(error.code)) {
          // The provider refused the write or authorization failed before it was made.
          await modify(row, target => target.write?.marker === marker && target.write.state === "checking" ?
            { ...target.write, state: "waiting", marker: undefined } : target.write);
          throw error;
        }
        if (!isWorkspaceError(error) || error.code !== "unavailable") throw error;
      }
    }
    if (!paired.history || !paired.receipt) throw denied();
    const { history, receipt } = paired;
    const previous = claimed.write!.search;
    const byId = accepted && await sender.ask(app, binding.get(channel, accepted),
      response => ({ ok: binding.verifiesReceipt(response, channel, accepted!, bot, marker) }), live, "privateChannel");
    const found = accepted && byId && "ok" in byId && byId.ok ? { message: accepted } : await findPairedReceipt(previous, cursor => sender.ask(app, history(channel, undefined, cursor, marker),
      response => receipt(response, bot, marker, undefined, channel), live, "privateChannel"), true);
    if ("failed" in found) throw denied();
    await live();
    const updated = await modify(row, target => {
      const current = target.write;
      if (!current || current.marker !== marker) throw denied();
      if (current.state === "ready" || current.search?.cursor !== previous?.cursor) return current;
      if (found.message) return { ...current, state: "ready", search: undefined };
      if (current.search?.cursor === found.search?.cursor) return current;
      return { ...current, search: found.search };
    }, authorize);
    return channelWriteStatus(updated, now());
  }
  return { change, access, capture };
}
