import { createHash, randomUUID } from "node:crypto";
import { chatPlatformEvents, keptConnectionNotes, keptConnectionReasons, type InstallationConnection, type KeptConnectionReason } from "@open-workspace/core/chat-platform-installations";
import type { ChatPlatformConnector } from "@open-workspace/core/chat-platform";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { KeptChatEnd } from "@open-workspace/server-core/chat-platforms";
import type { KeptConnections, KeptConnectionSource, KeptConnectionStatus, OpenOutsideSocket } from "@open-workspace/server-core/kept-connections";
import { readCredentials, sendable, sendingMark } from "./chat-platform-credentials.ts";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import type { SendPrivate } from "./chat-platform-links.ts";
import { sendReceiptPrivately, type chatPlatformReceiver } from "./chat-platform-receiver.ts";
import { knownInstallation, type ChatPlatformRepository, type StoredConnection, type StoredInstallation } from "./chat-platform-repository.ts";
import type { ChatPlatformSender } from "./chat-platform-sender.ts";

/*
 * The connections the workers keep for chat installations (BRG-061): one for each active installation of a platform
 * whose registry entry has `keep`, held by one worker process through the cluster's lease (server-core's
 * kept-connections). What the connection receives goes through the receiver every delivery takes, verified, read,
 * claimed once and handed over; where it resumes after a delivery is written in the same transaction as the claim, so
 * that a process taking the connection over resumes from the last delivery taken and nothing is lost or taken twice.
 *
 * Every write about a connection names its holder and the fence of its lease. A process that was paused past its
 * lease, or cut off from the database, and replaced, can neither take the row back nor write into it.
 */

export const KEPT_CHAT_SOURCE = "identity.chat";

/** A connection is another one when what requests are sent with, or a value that is no secret, changes: a new token
 * opens a new session, and the servers the installation answers in are read as the connection opens. */
export function keptKey(row: StoredInstallation, connector: Pick<ChatPlatformConnector, "credentials" | "sendsWith">) {
  const open = connector.credentials.filter(field => !field.secret).map(field => {
    const kept = row.credentials[field.id];
    return kept && "value" in kept ? kept.value : null;
  });
  return row.id + "." + createHash("sha256").update(JSON.stringify([sendingMark(connector, row), open, ...(row.privateChannelMessages ? [true] : [])])).digest("base64url").slice(0, 16);
}

/** What the connection left to resume from, kept with the key it was opened under. */
interface Kept { key: string; resume: string }
const keptResume = (row: StoredConnection | undefined, key: string) => {
  if (!row?.resume) return undefined;
  try {
    const kept = JSON.parse(row.resume) as Kept;
    return kept.key === key ? kept.resume : undefined;
  } catch { return undefined; }
};
const reasonOf = (reason: string): KeptConnectionReason =>
  (keptConnectionReasons as readonly string[]).includes(reason) ? reason as KeptConnectionReason : "dropped";
const notesOf = (notes: readonly string[] | undefined) => notes?.filter((note): note is (typeof keptConnectionNotes)[number] => (keptConnectionNotes as readonly string[]).includes(note));

export function keptChatConnections(chat: ChatPlatformServices, options: {
  keeper: KeptConnections; sender: ChatPlatformSender; socket: OpenOutsideSocket; holder: string;
  receive: ReturnType<typeof chatPlatformReceiver>; sendPrivate: SendPrivate; log?(message: string): void;
}) {
  const { repository, platforms, secrets, events, now } = chat;
  const { keeper, sender, socket, holder, receive, sendPrivate } = options;
  // The installations the last round wanted, by their key.
  const wanted = new Map<string, { workspace: string; id: string }>();
  const kept = () => (platforms.list().filter(entry => entry.keptConnection).map(entry => entry.platform));
  const system = (row: StoredInstallation): ExecutionContext => ({ workspace: row.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() });

  async function announce(row: StoredInstallation, status: KeptConnectionStatus) {
    const installation = knownInstallation(row);
    if (installation === undefined) return;
    await events.publish(system(row), chatPlatformEvents.connection.type, { id: row.id, platform: row.platform, installation, state: status.state,
      ...(status.state === "reconnecting" ? { reason: reasonOf(status.reason) } : {}) }, { subject: row.id });
  }

  /** The row as this holder may write it, inside a transaction: nothing when another holder or a later fence has it. */
  async function mine(store: ChatPlatformRepository, row: StoredInstallation, fence: number) {
    const current = await store.connection(row.id);
    return current && current.holder === holder && current.fence === fence ? current : undefined;
  }

  /** Writes a state while this process holds the connection under `fence`, and tells of it once it changed. */
  async function state(row: StoredInstallation, fence: number, status: KeptConnectionStatus, change?: { resume?: string | null; key: string; notes?: string[] }) {
    await repository.atomically(async store => {
      const current = await mine(store, row, fence);
      if (!current) return;
      const reason = status.state === "reconnecting" ? reasonOf(status.reason) : undefined;
      const changed = current.state !== status.state || current.reason !== reason;
      const { reason: _before, resume: _resume, notes: _notes, ...kept } = current;
      const resume = change?.resume === undefined ? current.resume : change.resume === null ? undefined : JSON.stringify({ key: change.key, resume: change.resume } satisfies Kept);
      const notes = change?.notes ?? current.notes;
      const next: StoredConnection = { ...kept, state: status.state, ...(reason ? { reason } : {}), since: changed ? now() : current.since, updatedAt: now(),
        ...(resume === undefined ? {} : { resume }), ...(notes?.length ? { notes } : {}) };
      if (!await store.setConnection(next)) return;
      // The first connection is the installation's first verified contact, as the first signed request is over HTTP.
      if (status.state === "connected") {
        const installation = await store.installation(row.workspace, row.id);
        if (installation && installation.verifiedAt === undefined) {
          installation.verifiedAt = installation.updatedAt = now();
          await store.update(installation);
          await events.publish(system(row), chatPlatformEvents.changed.type,
            { id: row.id, platform: row.platform, installation: knownInstallation(row), change: "updated" }, { subject: row.id });
        }
      }
      if (changed) await announce(row, status);
    });
  }

  /** Where the connection resumes, written while this process holds it under `fence`. */
  async function remember(store: ChatPlatformRepository, row: StoredInstallation, fence: number, key: string, resume: string) {
    const current = await mine(store, row, fence);
    if (current) await store.setConnection({ ...current, resume: JSON.stringify({ key, resume } satisfies Kept), updatedAt: now() });
  }

  const source: KeptConnectionSource = {
    name: KEPT_CHAT_SOURCE,
    async wanted() {
      const platformIds = kept();
      const rows = platformIds.length ? await repository.activeOn(platformIds) : [];
      wanted.clear();
      for (const row of rows) {
        const entry = platforms.get(row.platform);
        if (!entry?.keep || !row.botUserId) continue;
        const connector = entry.connect(row.botUserId);
        if (!sendable(connector, row)) continue;
        wanted.set(keptKey(row, connector), { workspace: row.workspace, id: row.id });
      }
      return [...wanted.keys()];
    },
    async hold(key, { signal, fence, report }) {
      const named = wanted.get(key);
      const row = named && await repository.installation(named.workspace, named.id);
      const entry = row && platforms.get(row.platform);
      const installation = row && knownInstallation(row);
      if (!row || !entry?.keep || installation === undefined || row.state !== "active") return { reason: "starting", afterMs: 60_000 };
      const connector = entry.connect(row.botUserId);
      if (keptKey(row, connector) !== key) return { reason: "starting", afterMs: 60_000 };
      const stored = await repository.atomically(store => store.holdConnection(row.id, holder, fence, now()));
      // A holder with a later fence wrote the connection: this holding is stale. Its lease is given back, so that the
      // next take, by this process or another, has a later fence.
      if (!stored) return { reason: "starting", stale: true };
      const credentials = await readCredentials(secrets, connector, row);
      const end: KeptChatEnd = await entry.keep.hold({
        installation, credentials, privateChannelMessages: row.privateChannelMessages, resume: keptResume(stored, key), signal, socket, now,
        send: request => sender.fetchFor(row, credentials, request),
        async connected(resume, notes) {
          await state(row, fence, { state: "connected" }, { resume, key, notes: notesOf(notes) });
          await report({ state: "connected" });
        },
        async progress(resume) {
          await repository.atomically(store => remember(store, row, fence, key, resume));
        },
        async deliver(delivery, resume) {
          const receipt = await receive(row.platform, installation, delivery, { channel: "automation", requestId: randomUUID() },
            store => remember(store, row, fence, key, resume));
          // Not taken, for a reason other than an installation turned off meanwhile: the connection ends, and resumes
          // from the last delivery taken.
          if (receipt.status !== 200 && receipt.status !== 404) throw new Error(`The receiver answered ${receipt.status}.`);
          if (receipt.privateRequest && receipt.row) {
            try { await sendReceiptPrivately(sendPrivate, receipt); }
            catch (error) {
              // The receipt is committed; a fresh mention can request another address.
              options.log?.(`A private message for the ${row.platform} installation ${row.id} could not be sent: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        },
      });
      if (end.refused) {
        // The platform refused the credentials: the installation is revoked as a refused send revokes it.
        await repository.atomically(async store => {
          const current = await store.installation(row.workspace, row.id);
          if (current && keptKey(current, connector) === key && current.state === "active") await sender.revoke(store, current, system(row));
        });
      }
      if (end.resume !== undefined) await state(row, fence, { state: "reconnecting", reason: end.reason }, { resume: end.resume, key });
      return { reason: end.reason, ...(end.afterMs === undefined ? {} : { afterMs: end.afterMs }) };
    },
    async report(key, status, fence) {
      // A connection says it is connected itself, with where it resumes from.
      if (status.state === "connected") return;
      const named = wanted.get(key);
      const row = named && await repository.installation(named.workspace, named.id);
      if (row) await state(row, fence, status);
    },
  };
  keeper.add(source);

  /** Where an installation's connection stands, as Admin and programs read it, on whichever machine they ask. */
  async function connectionOf(row: StoredInstallation): Promise<InstallationConnection | undefined> {
    const entry = platforms.get(row.platform);
    if (!entry?.keep) return undefined;
    if (row.state !== "active" || knownInstallation(row) === undefined) return { state: "off" };
    const connector = entry.connect(row.botUserId);
    const [lease, stored] = await Promise.all([keeper.leaseOf(KEPT_CHAT_SOURCE, keptKey(row, connector)), repository.connection(row.id)]);
    const notes = notesOf(stored?.notes);
    const noted = notes?.length ? { notes } : {};
    if (!lease) return { state: "reconnecting", reason: "unheld", ...(stored ? { since: stored.updatedAt } : {}), ...noted };
    if (!stored || stored.holder !== lease.holder || stored.fence !== lease.fence) return { state: "reconnecting", reason: "starting", ...noted };
    return { state: stored.state, ...(stored.reason ? { reason: reasonOf(stored.reason) } : {}), since: stored.since, ...noted };
  }

  return { connectionOf };
}

export type KeptChat = ReturnType<typeof keptChatConnections>;
