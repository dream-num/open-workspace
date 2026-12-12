import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

interface Target { url: string; account: string; user: string; password: string }
interface Folder { folder: string; source: number; target: number; copied: number; skipped: number; failed: number }
export interface Progress {
  folders: Folder[];
  failures: { folder: string; uid: number; size: number; reason: "copy_failed" | "ambiguous" | "target_unavailable" | "disk_full" }[];
}
type Box = { id: string; name: string; role?: string; parentId?: string };
class FullMailbox extends Error {}
const sameSet = (actual: Record<string, boolean>, expected: string[]) => Object.keys(actual).length === expected.length && expected.every(value => actual[value]);
const mail = "urn:ietf:params:jmap:mail";
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const urlFor = (template: string, values: Record<string, string>) => template.replace(/\{([^}]+)\}/g, (_, key: string) => encodeURIComponent(values[key] ?? ""));

async function destination(target: Target, signal?: AbortSignal) {
  const origin = new URL(target.url).origin;
  const authorization = "Basic " + Buffer.from(target.user + ":" + target.password).toString("base64");
  async function http(path: string, init: RequestInit = {}) {
    let url = new URL(path, origin);
    for (let redirect = 0; redirect < 4; redirect++) {
      if (url.origin !== origin || url.username || url.password) throw new Error("Unexpected JMAP destination.");
      const reply = await fetch(url, { ...init, signal, redirect: "manual", headers: { ...init.headers, authorization } });
      if (reply.status >= 300 && reply.status < 400 && !init.method && reply.headers.has("location")) {
        await reply.body?.cancel();
        url = new URL(reply.headers.get("location")!, url);
        continue;
      }
      if (!reply.ok) throw new Error("The target refused a request.");
      return reply;
    }
    throw new Error("The target redirected too often.");
  }
  const discovery = new URL(target.url);
  if (discovery.pathname === "/") discovery.pathname = "/.well-known/jmap";
  const session = await (await http(discovery.href)).json() as { apiUrl: string; uploadUrl: string; downloadUrl: string; primaryAccounts: Record<string, string> };
  if (session.primaryAccounts?.[mail] !== target.account) throw new Error("The target mailbox changed.");
  // Vandelay also uses the advertised API address when provisioning folders. Reject a redirected endpoint first.
  for (const path of [session.apiUrl, session.uploadUrl, session.downloadUrl]) {
    if (new URL(path, origin).origin !== origin) throw new Error("Unexpected JMAP destination.");
  }
  async function call<T>(method: string, args: object): Promise<T> {
    const response = await http(session.apiUrl, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", mail], methodCalls: [[method, { accountId: target.account, ...args }, "a"]] }) });
    const result = await response.json() as { methodResponses: [string, T, string][] };
    if (result.methodResponses[0]?.[0] !== method) throw new Error("The target refused a JMAP method.");
    return result.methodResponses[0][1];
  }
  return {
    call,
    async digest(blobId: string) {
      const reply = await http(urlFor(session.downloadUrl, { accountId: target.account, blobId, name: "mail.eml", type: "message/rfc822" }));
      if (!reply.body) throw new Error("The target did not return the message bytes.");
      const digest = createHash("sha256");
      for await (const bytes of reply.body) digest.update(bytes);
      return digest.digest("hex");
    },
    async create(bytes: Uint8Array, receivedAt: string, folders: string[], flags: string[]) {
      const uploaded = await http(urlFor(session.uploadUrl, { accountId: target.account }), { method: "POST",
        headers: { "content-type": "message/rfc822" }, body: Buffer.from(bytes) });
      const { blobId } = await uploaded.json() as { blobId: string };
      const set = (ids: string[]) => Object.fromEntries(ids.map(id => [id, true]));
      const reply = await call<{ created?: { item?: { id: string } }; notCreated?: { item?: { type?: string } } }>("Email/import", {
        emails: { item: { blobId, mailboxIds: set(folders), keywords: set(flags), receivedAt } },
      });
      if (reply.notCreated?.item?.type === "overQuota") throw new FullMailbox("The target has insufficient space.");
      if (!reply.created?.item?.id) throw new Error("The target did not import this message.");
      return reply.created.item.id;
    },
  };
}
export const verifiedDestination = destination;

/** The native exporter's Message-ID shortcut conflates independent deliveries. Match actual bytes, arrival time,
 * folder membership and multiplicity, and persist the source positions that own each target ID. */
export async function deliverArchive(options: {
  snapshot: string; receipts: string; target: Awaited<ReturnType<typeof destination>>; count(folder: string): Promise<number>;
  signal?: AbortSignal; retryOnly?: boolean; progress?(value: Progress): void;
}) {
  const receiptFile = await open(options.receipts, "a", 0o600);
  await receiptFile.close();
  const archive = new DatabaseSync(options.snapshot, { readOnly: true });
  const ledger = new DatabaseSync(options.receipts);
  const report: Progress = { folders: [], failures: [] };
  try {
    ledger.exec(`CREATE TABLE IF NOT EXISTS receipts(source TEXT PRIMARY KEY, target TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS receipts_by_target ON receipts(target);
      CREATE TABLE IF NOT EXISTS failed(source TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS folder_versions(folder TEXT PRIMARY KEY, validity INTEGER NOT NULL);`);
    const found = ledger.prepare("SELECT target FROM receipts WHERE source=?");
    const taken = ledger.prepare("SELECT 1 FROM receipts WHERE target=?");
    const keep = ledger.prepare("INSERT INTO receipts VALUES (?,?) ON CONFLICT(source) DO UPDATE SET target=excluded.target");
    const failure = ledger.prepare("INSERT INTO failed VALUES (?) ON CONFLICT DO NOTHING");
    const failed = ledger.prepare("SELECT 1 FROM failed WHERE source=?");
    const clear = ledger.prepare("DELETE FROM failed WHERE source=?");
    const version = ledger.prepare("SELECT validity FROM folder_versions WHERE folder=?");
    const remember = ledger.prepare("INSERT INTO folder_versions VALUES (?,?) ON CONFLICT DO NOTHING");
    const { list } = await options.target.call<{ list: Box[] }>("Mailbox/get", { ids: null, properties: ["id", "name", "role", "parentId"] });
    const boxes = new Map<number, { remote: string; folder: Folder }>();
    const pending = archive.prepare(`SELECT m.id,m.name,m.role,m.parent_id,s.folder,s.uidvalidity FROM mailboxes m
      JOIN sync_id_imap s ON s.type_name='mailbox' AND s.local_id=m.id`).all();
    while (pending.length) {
      const start = pending.length;
      for (const row of [...pending]) {
        const parent = row.parent_id === null ? undefined : boxes.get(Number(row.parent_id));
        if (row.parent_id !== null && !parent) continue;
        const box = list.find(box => row.role ? box.role === row.role : (box.parentId ?? null) === (parent?.remote ?? null) && box.name === row.name);
        if (!box) throw new Error("The target folder was not created.");
        const name = String(row.folder), validity = Number(row.uidvalidity);
        const previous = version.get(name);
        if (previous && Number(previous.validity) !== validity) throw new Error("The source folder changed its UID validity.");
        remember.run(name, validity);
        const folder = { folder: name, source: await options.count(name), target: 0, copied: 0, skipped: 0, failed: 0 };
        boxes.set(Number(row.id), { remote: box.id, folder });
        report.folders.push(folder);
        pending.splice(pending.indexOf(row), 1);
      }
      if (pending.length === start) throw new Error("The source folder hierarchy is incomplete.");
    }
    const refreshCounts = async () => {
      for (const { remote, folder } of boxes.values()) {
        const answer = await options.target.call<{ total: number }>("Email/query", { filter: { inMailbox: remote }, calculateTotal: true, limit: 0 });
        if (!Number.isSafeInteger(answer.total)) throw new Error("The target did not report a folder count.");
        folder.target = answer.total;
      }
      options.progress?.(report);
    };
    await refreshCounts();
    const entries = archive.prepare("SELECT folder, uidvalidity, uid FROM ow_source_entries WHERE email=? ORDER BY folder,uid");
    const raw = archive.prepare("SELECT data FROM blobs WHERE id=?");
    const size = archive.prepare("SELECT length(data) AS size FROM blobs WHERE id=?");
    for (const row of archive.prepare("SELECT id,blob_id,received_at,mailbox_ids,keywords FROM emails ORDER BY id").iterate()) {
      options.signal?.throwIfAborted();
      const positions = entries.all(row.id);
      if (!positions.length) throw new Error("A source message has no position.");
      const keys = positions.map(pos => JSON.stringify([pos.folder, pos.uidvalidity, pos.uid]));
      if (options.retryOnly && !keys.some(key => failed.get(key))) continue;
      const destinations = (JSON.parse(String(row.mailbox_ids)) as number[]).map(id => boxes.get(id)!);
      if (destinations.some(box => !box)) throw new Error("A source message has an unknown folder.");
      const ids = destinations.map(box => box.remote);
      const receipt = keys.map(key => found.get(key)?.target).find(Boolean);
      let existing = receipt && String(receipt), copied = false;
      try {
        if (!existing) {
          // The previous process may have stopped after the mail server committed and before we saved its receipt.
          const bytes = raw.get(row.blob_id)!.data as Uint8Array;
          const flags = JSON.parse(String(row.keywords)) as string[];
          const at = Date.parse(String(row.received_at)), digest = hash(bytes);
          let position = 0;
          for (;;) {
            const reply = await options.target.call<{ ids: string[] }>("Email/query", { filter: {
              after: new Date(at - 1_000).toISOString(), before: new Date(at + 1_000).toISOString(), minSize: bytes.length, maxSize: bytes.length + 1,
            }, position, limit: 128 });
            if (!reply.ids.length) break;
            const { list: candidates } = await options.target.call<{ list: { id: string; blobId: string; receivedAt: string; mailboxIds: Record<string, boolean>; keywords: Record<string, boolean> }[] }>(
              "Email/get", { ids: reply.ids, properties: ["id", "blobId", "receivedAt", "mailboxIds", "keywords"] });
            for (const candidate of candidates) {
              if (taken.get(candidate.id) || Date.parse(candidate.receivedAt) !== at) continue;
              if (!sameSet(candidate.mailboxIds, ids) || !sameSet(candidate.keywords, flags)) continue;
              if (await options.target.digest(candidate.blobId) === digest) { existing = candidate.id; break; }
            }
            if (existing || reply.ids.length < 128) break;
            position += reply.ids.length;
          }
          if (!existing) {
            existing = await options.target.create(bytes, String(row.received_at), ids, flags);
            copied = true;
          }
        }
        ledger.exec("BEGIN");
        try {
          for (const key of keys) { keep.run(key, existing); clear.run(key); }
          ledger.exec("COMMIT");
        } catch (error) { ledger.exec("ROLLBACK"); throw error; }
        for (const box of destinations) box.folder[copied ? "copied" : "skipped"]++;
      } catch (error) {
        options.signal?.throwIfAborted();
        for (const key of keys) failure.run(key);
        for (const pos of positions) report.failures.push({ folder: String(pos.folder), uid: Number(pos.uid), size: Number(size.get(row.blob_id)?.size ?? 0), reason: error instanceof FullMailbox ? "disk_full" : "copy_failed" });
        for (const box of destinations) box.folder.failed++;
      }
      options.progress?.(report);
    }
    await refreshCounts();
    return report;
  } finally { archive.close(); ledger.close(); }
}
