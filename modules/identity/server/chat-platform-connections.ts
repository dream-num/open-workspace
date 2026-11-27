import { createHash, randomUUID } from "node:crypto";
import { chatPlatformEvents, keptConnectionReasons, type InstallationConnection, type KeptConnectionReason } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import type { KeptChatEnd } from "@open-workspace/server-core/chat-platforms";
import type { KeptConnections, KeptConnectionSource, KeptConnectionStatus, OpenOutsideSocket } from "@open-workspace/server-core/kept-connections";
import { readCredentials, sendable, sendingMark } from "./chat-platform-credentials.ts";
import type { ChatPlatformServices } from "./chat-platform-installations.ts";
import type { SendPrivate } from "./chat-platform-links.ts";
import type { chatPlatformReceiver } from "./chat-platform-receiver.ts";
import { knownInstallation, type StoredConnection, type StoredInstallation } from "./chat-platform-repository.ts";
import type { ChatPlatformSender } from "./chat-platform-sender.ts";

/*
 * The connections the workers keep for chat installations (BRG-061): one for each active installation of a platform
 * whose registry entry has `keep`, held by one worker process through the cluster's lease (server-core's
 * kept-connections). What the connection receives goes through the receiver every delivery takes, verified, read,
 * claimed once and handed over; where it resumes after a delivery is written in the same transaction as the claim, so
 * that a process taking the connection over resumes from the last delivery taken and nothing is lost or taken twice.
 */

export const KEPT_CHAT_SOURCE = "identity.chat";

/** A connection is another one when what requests are sent with changes: a new token opens a new session. */
export const keptKey = (row: StoredInstallation, mark: string) => row.id + "." + createHash("sha256").update(mark).digest("base64url").slice(0, 16);

/** What the connection left to resume from, kept with the credentials it was opened with. */
interface Kept { mark: string; resume: string }
const keptResume = (row: StoredConnection | undefined, mark: string) => {
  if (!row?.resume) return undefined;
  try {
    const kept = JSON.parse(row.resume) as Kept;
    return kept.mark === mark ? kept.resume : undefined;
  } catch { return undefined; }
};
const reasonOf = (reason: string): KeptConnectionReason =>
  (keptConnectionReasons as readonly string[]).includes(reason) ? reason as KeptConnectionReason : "dropped";

export function keptChatConnections(chat: ChatPlatformServices, options: {
  keeper: KeptConnections; sender: ChatPlatformSender; socket: OpenOutsideSocket; holder: string;
  receive: ReturnType<typeof chatPlatformReceiver>; sendPrivate: SendPrivate;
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

  /** Writes a state while this process holds the connection, and tells of it once it changed. */
  async function state(row: StoredInstallation, status: KeptConnectionStatus, change?: { resume: string | null; mark: string }) {
    await repository.atomically(async store => {
      const current = await store.connection(row.id);
      if (!current || current.holder !== holder) return;
      const reason = status.state === "reconnecting" ? reasonOf(status.reason) : undefined;
      const changed = current.state !== status.state || current.reason !== reason;
      const next: StoredConnection = { installationId: row.id, holder, state: status.state, ...(reason ? { reason } : {}), since: changed ? now() : current.since,
        updatedAt: now(), ...(change === undefined ? current.resume === undefined ? {} : { resume: current.resume }
          : change.resume === null ? {} : { resume: JSON.stringify({ mark: change.mark, resume: change.resume } satisfies Kept) }) };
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
        wanted.set(keptKey(row, sendingMark(connector, row)), { workspace: row.workspace, id: row.id });
      }
      return [...wanted.keys()];
    },
    async hold(key, signal, report) {
      const named = wanted.get(key);
      const row = named && await repository.installation(named.workspace, named.id);
      const entry = row && platforms.get(row.platform);
      const installation = row && knownInstallation(row);
      if (!row || !entry?.keep || installation === undefined || row.state !== "active") return { reason: "starting", afterMs: 60_000 };
      const connector = entry.connect(row.botUserId);
      const mark = sendingMark(connector, row);
      if (keptKey(row, mark) !== key) return { reason: "starting", afterMs: 60_000 };
      const stored = await repository.atomically(store => store.holdConnection(row.id, holder, now()));
      const credentials = await readCredentials(secrets, connector, row);
      const end: KeptChatEnd = await entry.keep.hold({
        installation, credentials, resume: keptResume(stored, mark), signal, socket, now,
        send: request => sender.fetchFor(row, credentials, request),
        async connected(resume) {
          await state(row, { state: "connected" }, { resume, mark });
          await report({ state: "connected" });
        },
        async deliver(delivery, resume) {
          const receipt = await receive(row.platform, installation, delivery, { channel: "automation", requestId: randomUUID() }, async store => {
            const current = await store.connection(row.id);
            if (current?.holder === holder) {
              await store.setConnection({ ...current, resume: JSON.stringify({ mark, resume } satisfies Kept), updatedAt: now() });
            }
          });
          if (receipt.privateRequest && receipt.row) {
            try { await sendPrivate(receipt.row, receipt.privateRequest); }
            catch { /* The receipt is committed. A fresh mention can request another address. */ }
          }
        },
      });
      if (end.refused) {
        // The platform refused the credentials: the installation is revoked as a refused send revokes it.
        await repository.atomically(async store => {
          const current = await store.installation(row.workspace, row.id);
          if (current && sendingMark(connector, current) === mark && current.state === "active") await sender.revoke(store, current, system(row));
        });
      }
      if (end.resume !== undefined) await state(row, { state: "reconnecting", reason: end.reason }, { resume: end.resume, mark });
      return { reason: end.reason, ...(end.afterMs === undefined ? {} : { afterMs: end.afterMs }) };
    },
    async report(key, status) {
      // A connection says it is connected itself, with where it resumes from.
      if (status.state === "connected") return;
      const named = wanted.get(key);
      const row = named && await repository.installation(named.workspace, named.id);
      if (row) await state(row, status);
    },
  };
  keeper.add(source);

  /** Where an installation's connection stands, as Admin and programs read it, on whichever machine they ask. */
  async function connectionOf(row: StoredInstallation): Promise<InstallationConnection | undefined> {
    const entry = platforms.get(row.platform);
    if (!entry?.keep) return undefined;
    if (row.state !== "active" || knownInstallation(row) === undefined) return { state: "off" };
    const connector = entry.connect(row.botUserId);
    const [lease, stored] = await Promise.all([keeper.leaseOf(KEPT_CHAT_SOURCE, keptKey(row, sendingMark(connector, row))), repository.connection(row.id)]);
    if (!lease) return { state: "reconnecting", reason: "unheld", ...(stored ? { since: stored.updatedAt } : {}) };
    if (!stored || stored.holder !== lease.holder) return { state: "reconnecting", reason: "starting" };
    return { state: stored.state, ...(stored.reason ? { reason: reasonOf(stored.reason) } : {}), since: stored.since };
  }

  return { connectionOf };
}

export type KeptChat = ReturnType<typeof keptChatConnections>;
