import { randomUUID } from "node:crypto";
import type { ImapFlow } from "imapflow";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isAddress, type FolderRole, type ImportFolderCount, type ImportView } from "@open-workspace/mail-contracts";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import type { Events } from "@open-workspace/server-core/events";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { organizationAdministers } from "./instance.ts";
import { compose, keyOf } from "./mime.ts";
import { imapClient, type ImapSettings } from "./providers/imap.ts";
import { jmapClient, type JmapClient } from "./providers/jmap.ts";
import type { ImportItem, ImportRecord, InstanceRecord, MailboxRecord, MailRepository } from "./repository.ts";

/*
 * Bringing old mail in (MAIL-100 to MAIL-107; decisions 0046 and 0048): one standard IMAP mailbox into one Stalwart
 * mailbox of the organization, by the workspace's own importer, as a task of the workspace's queues. The source is
 * opened read-only (EXAMINE) and every message fetched with BODY.PEEK, so nothing is marked there. Each message goes
 * in whole by JMAP's Email/import, with its date of arrival as receivedAt and its read, flagged, answered and draft
 * marks; one the source shows in several folders becomes one message in several folders. What was copied is
 * remembered by folder, UIDVALIDITY and UID, and what the target already holds by Message-ID or a hash, so running
 * again copies only what is new or failed. Nothing of a message's content is kept: no working copy, and failures
 * name the folder, the UID, the size and the reason only.
 */

const SPECIAL: Record<string, FolderRole> = { "\\Sent": "sent", "\\Drafts": "drafts", "\\Trash": "trash", "\\Junk": "junk", "\\Archive": "archive" };
/** Folders without special-use marks, known by their usual names (MAIL-101). */
const NAMES: Record<string, FolderRole> = {
  inbox: "inbox", sent: "sent", "sent items": "sent", "sent mail": "sent", "[gmail]/sent mail": "sent", drafts: "drafts", "[gmail]/drafts": "drafts",
  trash: "trash", "deleted items": "trash", "deleted messages": "trash", "[gmail]/trash": "trash", "[gmail]/bin": "trash", junk: "junk", spam: "junk",
  "junk e-mail": "junk", "junk email": "junk", "[gmail]/spam": "junk", archive: "archive", archives: "archive",
};
/** Gmail's views that are not folders of their own (MAIL-101). */
const VIEWS = new Set(["\\All", "\\Important", "\\Flagged"]);
const GMAIL_VIEWS = /^\[gmail\]\/(all mail|important|starred)$/i;
const KEYWORDS: Record<string, string> = { "\\Seen": "$seen", "\\Flagged": "$flagged", "\\Answered": "$answered", "\\Draft": "$draft", "$Forwarded": "$forwarded" };
const SAVE_EVERY = 25;

export interface ImporterOptions {
  repository: MailRepository;
  secrets: SecretStore;
  events?: Events;
  tasks?: Tasks;
  instanceOf(workspace: string): Promise<InstanceRecord | undefined>;
  /** Whether a source on this machine may be reached without TLS: for the tests' stand-in only. */
  testing: boolean;
  now?(): number;
}

type Source = { address: string; host: string; port: number; security: "tls" | "starttls" | "none"; login?: string; password?: string; binding?: string };

export function createImporter(options: ImporterOptions) {
  const { repository, secrets, events } = options;
  const now = options.now ?? Date.now;
  const administering = (context: ExecutionContext) => {
    if (!organizationAdministers(context)) throw new WorkspaceError("forbidden", "Only the organization's administrators bring old mail in.");
  };
  const announce = async (context: ExecutionContext, record: ImportRecord) => {
    if (events) await events.publish(context, "mail.import.changed", { import: record.id, state: record.state, mailbox: record.target.mailbox, copied: totals(record).copied, failed: totals(record).failed }, { subject: record.target.mailbox });
  };
  const totals = (record: ImportRecord) => record.folders.reduce((sum, folder) => ({
    source: sum.source + folder.source, copied: sum.copied + folder.copied, skipped: sum.skipped + folder.skipped, failed: sum.failed + folder.failed,
  }), { source: 0, copied: 0, skipped: 0, failed: 0 });

  async function viewOf(record: ImportRecord): Promise<ImportView> {
    const credential = record.source.binding ? "binding" : record.source.secretRef && await secrets.read(record.source.secretRef) ? "given" : "erased";
    return {
      id: record.id, source: { address: record.source.address, host: record.source.host, port: record.source.port, security: record.source.security, credential },
      target: record.target, state: record.state, ...(record.reason ? { reason: record.reason } : {}), ...(record.current ? { current: record.current } : {}),
      folders: record.folders, failures: record.failures, totals: totals(record), indexed: record.indexed, engine: record.engine, ...(record.task ? { task: record.task } : {}),
      createdBy: record.createdBy, createdAt: record.createdAt, ...(record.endedAt ? { endedAt: record.endedAt } : {}),
    };
  }
  async function found(context: ExecutionContext, id: string) {
    const record = await repository.import(context.workspace, id);
    if (!record) throw new WorkspaceError("not_found", "There is no such import.");
    return record;
  }

  /** The source's settings and its credential, opened for one run. */
  async function sourceOf(record: ImportRecord): Promise<{ settings: Pick<ImapSettings, "imapHost" | "imapPort" | "imapSecurity">; login: string; password: string }> {
    let password: string | undefined;
    if (record.source.binding) {
      const bound = await repository.mailbox(record.workspace, record.source.binding);
      password = bound?.secretRef ? await secrets.read(bound.secretRef) : undefined;
    } else if (record.source.secretRef) password = await secrets.read(record.source.secretRef);
    if (!password) throw new WorkspaceError("unauthenticated", "The source's credential is gone: reconnect the source with a new import.");
    return { settings: { imapHost: record.source.host, imapPort: record.source.port, imapSecurity: record.source.security }, login: record.source.login, password };
  }
  async function targetOf(record: ImportRecord): Promise<{ mailbox: MailboxRecord; jmap: JmapClient }> {
    const instance = await options.instanceOf(record.workspace);
    const mailbox = await repository.mailbox(record.workspace, record.target.mailbox);
    const secret = mailbox?.secretRef ? await secrets.read(mailbox.secretRef) : undefined;
    if (!instance || !mailbox || mailbox.provider !== "stalwart" || !secret) throw new WorkspaceError("not_configured", "The target mailbox is not on the organization's mail instance any more.");
    return { mailbox, jmap: jmapClient({ address: instance.address, login: mailbox.login ?? mailbox.address, secret, timeoutMs: 60_000 }) };
  }

  /** Opens the source to test it, with a reason a person can act on when it cannot be. */
  async function openSource(record: ImportRecord) {
    const source = await sourceOf(record);
    try {
      return await imapClient(source.settings, source.login, source.password);
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "unauthenticated") throw new WorkspaceError("unauthenticated", `The source refused its credential: reconnect the source. (${error.message})`);
      throw error;
    }
  }

  /** The source's folders, each with where it lands in the target, and how many it holds there, by STATUS. */
  async function plan(client: ImapFlow): Promise<{ path: string; target: string; role?: FolderRole; source: number }[]> {
    const planned = [];
    for (const entry of await client.list()) {
      if (VIEWS.has(entry.specialUse ?? "") || GMAIL_VIEWS.test(entry.path) || entry.flags?.has("\\Noselect")) continue;
      const role = entry.path.toUpperCase() === "INBOX" ? "inbox" : SPECIAL[entry.specialUse ?? ""] ?? NAMES[entry.path.toLowerCase()];
      const status = await client.status(entry.path, { messages: true });
      planned.push({ path: entry.path, target: role ?? entry.path, ...(role ? { role } : {}), source: status ? status.messages ?? 0 : 0 });
    }
    return planned;
  }

  async function create(context: ExecutionContext, input: { source: Source; target: string }) {
    administering(context);
    const target = await repository.mailbox(context.workspace, input.target);
    if (!target || target.provider !== "stalwart") throw new WorkspaceError("invalid_input", "The target is a mailbox on the organization's own mail instance.");
    const source = input.source;
    if (!isAddress(source.address)) throw new WorkspaceError("invalid_input", `${source.address} is not an address.`);
    if (source.security === "none" && !(options.testing && /^(127\.|localhost$|::1$)/.test(source.host))) throw new WorkspaceError("invalid_input", "The source is reached with TLS or STARTTLS, so that its credential is protected on the way.");
    if (!source.binding && !source.password) throw new WorkspaceError("invalid_input", "Give the source's password for applications, or a mailbox its person bound.");
    let login = source.login?.trim() || source.address;
    let binding: string | undefined;
    if (source.binding) {
      const bound = await repository.mailbox(context.workspace, source.binding);
      if (!bound || bound.provider !== "imap") throw new WorkspaceError("invalid_input", "The source's binding is a mailbox bound by IMAP.");
      binding = bound.id;
      login = bound.login ?? bound.address;
    }
    const secretRef = source.password ? await secrets.write(source.password) : undefined;
    const record: ImportRecord = {
      workspace: context.workspace, id: `im${randomUUID().replaceAll("-", "").slice(0, 12)}`,
      source: { address: source.address.toLowerCase(), host: source.host.trim(), port: source.port, security: source.security, login, ...(secretRef ? { secretRef } : {}), ...(binding ? { binding } : {}), kind: "password" },
      target: { mailbox: target.id, address: target.address }, state: "ready", folders: [], failures: [], indexed: false, engine: "workspace",
      createdBy: { id: context.actor.id, name: context.actor.name }, createdAt: now(), version: 1,
    };
    // Both ends are tested before anything is kept: the source's folders and their counts, and the target's session.
    let client: ImapFlow | undefined;
    try {
      client = await openSource(record);
      record.folders = (await plan(client)).map((folder) => ({ folder: folder.path, target: folder.target, source: folder.source, inTarget: 0, copied: 0, skipped: 0, failed: 0 }));
      await (await targetOf(record)).jmap.session();
    } catch (error) {
      if (secretRef) await secrets.write("", secretRef);
      throw error;
    } finally { await client?.logout().catch(() => client?.close()); }
    await repository.putImport(record);
    await announce(context, record);
    return viewOf(record);
  }

  async function start(context: ExecutionContext, input: { id: string; onlyFailed?: boolean }) {
    administering(context);
    const record = await found(context, input.id);
    if (record.state === "running") return viewOf(record);
    if (record.state === "ended") throw new WorkspaceError("conflict", "This import has ended and its credential is erased. Start a new one.");
    if (!options.tasks) throw new WorkspaceError("not_configured", "This server runs no tasks, so it cannot bring mail in.");
    const task = await options.tasks.enqueue("mail.import.run", { id: record.id }, context, { priority: "batch" });
    const next: ImportRecord = { ...record, state: "running", onlyFailed: Boolean(input.onlyFailed), task: task.id, version: record.version + 1 };
    delete next.reason;
    await repository.putImport(next);
    await announce(context, next);
    return viewOf(next);
  }

  async function stop(context: ExecutionContext, id: string) {
    administering(context);
    const record = await found(context, id);
    if (record.task) await options.tasks?.cancel(record.task);
    const next: ImportRecord = { ...record, state: record.state === "running" ? "stopped" : record.state, version: record.version + 1 };
    await repository.putImport(next);
    await announce(context, next);
    return viewOf(next);
  }

  /** Ends an import: its credential is erased; it kept no working copy to erase (MAIL-105, MAIL-106). */
  async function end(context: ExecutionContext, id: string) {
    administering(context);
    const record = await found(context, id);
    if (record.state === "running") throw new WorkspaceError("conflict", "Stop the import before ending it.");
    if (record.source.secretRef) await secrets.write("", record.source.secretRef);
    const next: ImportRecord = { ...record, state: "ended", endedAt: now(), version: record.version + 1 };
    await repository.putImport(next);
    await announce(context, next);
    return viewOf(next);
  }

  /** Tells the person whose mailbox it is, in their mailbox, that their old mail is being copied, by whom, and when it ends (MAIL-100). */
  async function tell(jmap: JmapClient, record: ImportRecord, inbox: string, ending: boolean) {
    const text = ending
      ? `Your old mail from ${record.source.address} has been copied into this mailbox: ${totals(record).copied} messages copied, ${totals(record).skipped} already here, ${totals(record).failed} failed.`
      : `${record.createdBy.name} is copying your old mail from ${record.source.address} into this mailbox. You will be told here when it ends.`;
    const raw = await compose({
      from: { name: "Open Workspace", email: record.target.address }, to: [{ email: record.target.address }], cc: [], bcc: [], subject: ending ? "Your old mail has been copied" : "Your old mail is being copied",
      text, attachments: [], files: [], messageId: `${randomUUID()}@${record.target.address.slice(record.target.address.indexOf("@") + 1)}`,
    });
    const blob = await jmap.upload(raw, "message/rfc822");
    await jmap.call([["Email/import", { accountId: await jmap.accountFor(), emails: { n: { blobId: blob.blobId, mailboxIds: { [inbox]: true }, keywords: {} } } }, "i"]]);
  }

  /** One run, as the task on W14 runs it, and runs it again after a restart: what was copied is skipped. */
  async function run(workspace: string, id: string, signal: AbortSignal) {
    let record = await repository.import(workspace, id);
    if (!record || record.state === "ended") return { state: "ended" };
    const items = new Map((await repository.importItems(workspace, id)).map((item) => [`${item.folder}\u0000${item.uidValidity}\u0000${item.uid}`, item]));
    const byKey = new Map([...items.values()].filter((item) => item.emailId).map((item) => [item.key, item]));
    const { jmap } = await targetOf(record);
    const accountId = await jmap.accountFor();
    // Asked to stop: by the task's signal, which comes with its lease, or at once by the import's own state (MAIL-095).
    let halted = false;
    const stopping = async () => {
      if (signal.aborted || halted) return true;
      halted = (await repository.import(workspace, id))?.state === "stopped";
      return halted;
    };
    const save = async (change: Partial<ImportRecord>) => {
      record = { ...record!, ...change, version: record!.version + 1 };
      // A stop asked for meanwhile is kept: the run's own counts do not overwrite it.
      if (record.state === "running" && (await repository.import(workspace, id))?.state === "stopped") record.state = "stopped";
      await repository.putImport(record);
    };
    let client: ImapFlow;
    try {
      client = await openSource(record);
    } catch (error) {
      await save({ state: "failed", reason: (error as Error).message });
      return { state: "failed" };
    }
    try {
      // The target's folders, made where the source has one the target lacks, nested as on the source.
      const [mailboxes] = await jmap.call([["Mailbox/get", { accountId, ids: null }, "m"]]);
      const targets = mailboxes.list as { id: string; name: string; role?: string | null; parentId?: string | null }[];
      const inbox = targets.find((mailbox) => mailbox.role === "inbox")!.id;
      async function targetFolder(name: string, role?: FolderRole): Promise<string> {
        if (role) { const known = targets.find((mailbox) => mailbox.role === role); if (known) return known.id; }
        let parent: string | null = null;
        for (const part of name.split(/[/.]/).filter(Boolean)) {
          const known = targets.find((mailbox) => mailbox.name === part && (mailbox.parentId ?? null) === parent);
          if (known) { parent = known.id; continue; }
          const [made] = await jmap.call([["Mailbox/set", { accountId, create: { f: { name: part, parentId: parent } } }, "c"]]);
          const id = (made.created as Record<string, { id: string }>).f.id;
          targets.push({ id, name: part, parentId: parent });
          parent = id;
        }
        return parent ?? inbox;
      }
      if (!record.folders.some((folder) => folder.copied || folder.skipped)) await tell(jmap, record, inbox, false).catch(() => undefined);
      const planned = await plan(client);
      const folders: ImportFolderCount[] = planned.map((folder) => {
        const before = record!.folders.find((known) => known.folder === folder.path);
        return { folder: folder.path, target: folder.target, source: folder.source, inTarget: before?.inTarget ?? 0, copied: before?.copied ?? 0, skipped: before?.skipped ?? 0, failed: 0 };
      });
      const failures: ImportRecord["failures"] = [];
      await save({ folders, failures, state: "running" });
      for (const [index, folder] of planned.entries()) {
        if (await stopping()) break;
        const counts = folders[index];
        const mailboxId = await targetFolder(folder.path, folder.role);
        await save({ current: folder.path });
        const lock = await client.getMailboxLock(folder.path, { readOnly: true });
        let done = 0;
        try {
          const uidValidity = Number(client.mailbox ? client.mailbox.uidValidity : 0);
          const uids = ((await client.search({ all: true }, { uid: true })) || []).filter((uid) => {
            const item = items.get(`${folder.path}\u0000${uidValidity}\u0000${uid}`);
            return !item || item.state === "failed";
          }).filter((uid) => !record!.onlyFailed || items.get(`${folder.path}\u0000${uidValidity}\u0000${uid}`)?.state === "failed");
          for (const uid of uids) {
            if (await stopping()) break;
            const item: ImportItem = { workspace, importId: id, folder: folder.path, uidValidity, uid, key: "", state: "failed", size: 0 };
            try {
              const message = await client.fetchOne(String(uid), { uid: true, source: true, flags: true, internalDate: true, size: true }, { uid: true });
              if (!message || !message.source) throw new Error("the source did not give the message");
              item.size = message.size ?? message.source.length;
              item.key = await keyOf(message.source);
              const keywords = Object.fromEntries([...message.flags ?? []].map((flag) => KEYWORDS[flag]).filter(Boolean).map((keyword) => [keyword, true]));
              const copied = byKey.get(item.key);
              let existing = copied?.emailId;
              if (!existing && !item.key.startsWith("sha256:")) {
                // Already in the target, from an earlier import or delivered there: added to this folder, not copied again.
                const [query] = await jmap.call([["Email/query", { accountId, filter: { header: ["Message-ID", `<${item.key}>`] } }, "q"]]);
                existing = (query.ids as string[])[0];
              }
              if (existing) {
                await jmap.call([["Email/set", { accountId, update: { [existing]: { [`mailboxIds/${mailboxId}`]: true } } }, "u"]]);
                Object.assign(item, { emailId: existing, state: "copied" });
                counts.skipped++;
              } else {
                const blob = await jmap.upload(new Uint8Array(message.source), "message/rfc822");
                const receivedAt = message.internalDate ? new Date(message.internalDate).toISOString() : undefined;
                const [imported] = await jmap.call([["Email/import", { accountId, emails: { e: { blobId: blob.blobId, mailboxIds: { [mailboxId]: true }, keywords, ...(receivedAt ? { receivedAt } : {}) } } }, "i"]]);
                const made = (imported.created as Record<string, { id: string }> | undefined)?.e;
                if (!made) {
                  const refusal = Object.values(imported.notCreated as Record<string, { type: string; description?: string }> ?? {})[0];
                  throw new Error(refusal?.type === "overQuota" ? "the target mailbox is full" : `the target refused it (${refusal?.type ?? "no reason"})`);
                }
                Object.assign(item, { emailId: made.id, state: "copied" });
                counts.copied++;
              }
              delete item.reason;
              byKey.set(item.key, item);
            } catch (error) {
              if (signal.aborted) break;
              const reason = (error as Error).message;
              // A connection lost, a credential refused or a full target stops the import with that reason (MAIL-103).
              if (/full|quota/i.test(reason) || (error instanceof WorkspaceError && ["unauthenticated", "unavailable"].includes(error.code))) throw error;
              item.reason = reason.slice(0, 200);
              counts.failed++;
              failures.push({ folder: folder.path, uid, size: item.size, reason: item.reason });
            }
            await repository.putImportItem(item);
            items.set(`${folder.path}\u0000${uidValidity}\u0000${uid}`, item);
            if (++done % SAVE_EVERY === 0) await save({ folders, failures });
          }
        } finally { lock.release(); }
        const [counted] = await jmap.call([["Email/query", { accountId, filter: { inMailbox: mailboxId }, calculateTotal: true, limit: 1 }, "t"]]);
        counts.inTarget = Number(counted.total ?? 0);
        await save({ folders, failures });
      }
      if (await stopping()) {
        await save({ state: "stopped", current: undefined });
        return { state: "stopped" };
      }
      // Found by search once the target has indexed it (MAIL-027): asked by one copied message's Message-ID and words.
      const last = [...items.values()].reverse().find((item) => item.emailId && !item.key.startsWith("sha256:"));
      const indexed = last ? ((await jmap.call([["Email/query", { accountId, filter: { header: ["Message-ID", `<${last.key}>`] } }, "q"]]))[0].ids as string[]).length > 0 : true;
      await save({ state: "done", current: undefined, indexed, folders, failures });
      await tell(jmap, record, inbox, true).catch(() => undefined);
      return { state: "done" };
    } catch (error) {
      const message = error instanceof WorkspaceError && error.code === "unauthenticated" ? "The source refused its credential: reconnect the source." : (error as Error).message;
      await save({ state: "failed", reason: message, current: undefined });
      return { state: "failed" };
    } finally {
      await client.logout().catch(() => client.close());
    }
  }

  return {
    create, start, stop, end, run,
    get: async (context: ExecutionContext, id: string) => { administering(context); return viewOf(await found(context, id)); },
    list: async (context: ExecutionContext) => { administering(context); return Promise.all((await repository.imports(context.workspace)).map(viewOf)); },
    /** After the task ended, however it ended, the import says so too. */
    async ended(workspace: string, id: string, context: ExecutionContext) {
      const record = await repository.import(workspace, id);
      if (record) await announce(context, record);
    },
  };
}

export type Importer = ReturnType<typeof createImporter>;
