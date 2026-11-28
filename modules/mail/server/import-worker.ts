import type { ExecutionContext } from "@open-workspace/core/context";
import { mailImportReasons, type MailImportReason, type MailImportState, type MailImportView } from "@open-workspace/core/mail-import";
import { WorkspaceError } from "@open-workspace/core/errors";
import { RetryLater } from "@open-workspace/server-core/tasks";
import type { MailCredentials } from "./accounts.ts";
import type { MailImportRecord } from "./repository.ts";
import { imapSession } from "./providers/imap-client.ts";
import { stalwartClient } from "./providers/stalwart.ts";
import { hostAllowed, type MailSettings } from "./settings.ts";

export interface RemoteImport { revision: number; state: Exclude<MailImportState, "ready"> | "ending"; reason?: MailImportReason; folders?: MailImportView["folders"]; failures?: MailImportView["failures"] }

export function importWorker(settings: MailSettings, credentials: MailCredentials, allowImap: (context: ExecutionContext, provider: "imap") => Promise<void>) {
  async function pair(record: MailImportRecord, context: ExecutionContext, test: boolean) {
    await allowImap(context, "imap");
    const { workspace, sourceOwner, source, target } = record;
    const { binding, secret } = await credentials.imap(workspace, { owner: sourceOwner, address: source });
    if (binding.provider !== "imap" || binding.kind && binding.kind !== "personal" || !binding.server || typeof secret !== "string") {
      throw new WorkspaceError("precondition_failed", "Select a personal IMAP connection with an application password.");
    }
    if (!hostAllowed(binding.server.imap.host, await settings.imapServers(workspace))) {
      throw new WorkspaceError("forbidden", "The source is outside the organization's allowed IMAP hosts.");
    }
    const connection = await settings.connection(workspace);
    if (!connection || "reason" in connection) throw new WorkspaceError("precondition_failed", "Connect the organization's mail server first.");
    const client = stalwartClient(connection);
    if (!(await client.accounts()).some(account => account.address === target)) {
      throw new WorkspaceError("not_found", "Select an existing mailbox on the organization's mail server.");
    }
    const targetLogin = await client.importTarget(target);
    if (test) {
      const imap = await imapSession(binding.server.imap, binding.server.user, secret);
      await imap.logout();
    }
    return { source: { server: binding.server.imap, user: binding.server.user, password: secret }, target: targetLogin };
  }
  async function request(record: MailImportRecord, path: string, body?: object): Promise<RemoteImport | undefined> {
    const configured = await settings.importWorker(record.workspace);
    if (!configured) throw new WorkspaceError("precondition_failed", "The deployment has not connected its private mail import worker.");
    let response: Response;
    try {
      response = await fetch(configured.url + "/jobs/" + encodeURIComponent(record.archive) + path, {
        method: body ? "POST" : "GET", headers: { authorization: "Bearer " + configured.secret, "content-type": "application/json" },
        ...(body && { body: JSON.stringify(body) }), redirect: "error", signal: AbortSignal.timeout(15_000),
      });
    } catch { throw new RetryLater("The private mail import worker is unavailable.", 5_000, { unavailable: true }); }
    if (response.status === 404 && !body) return undefined;
    if (response.status === 429) throw new RetryLater("The mail import worker is busy.", 2_000);
    if (!response.ok) throw new WorkspaceError("unavailable", "The private mail import worker refused the request.");
    const result = await response.json() as Partial<RemoteImport>;
    if (!Number.isSafeInteger(result.revision) || !result.state || !["running", "complete", "stopped", "failed", "ending", "ended"].includes(result.state) || result.reason && !mailImportReasons.includes(result.reason)) {
      throw new WorkspaceError("unavailable", "The private mail import worker returned an invalid state.");
    }
    const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
    const folders = result.folders?.map(({ folder, source, target, copied, skipped, failed }) => {
      if (typeof folder !== "string" || ![source, target, copied, skipped, failed].every(count)) throw new WorkspaceError("unavailable", "Invalid migration counts.");
      return { folder, source, target, copied, skipped, failed };
    });
    const failures = result.failures?.map(({ folder, uid, size, reason }) => {
      if (typeof folder !== "string" || !count(uid) || !uid || !count(size) || !mailImportReasons.includes(reason)) throw new WorkspaceError("unavailable", "Invalid migration failure.");
      return { folder, uid, size, reason };
    });
    return { revision: result.revision!, state: result.state, ...(folders && { folders }), ...(failures && { failures }), ...(result.reason && { reason: result.reason }) };
  }
  return {
    async check(record: MailImportRecord, context: ExecutionContext) {
      if (!await settings.importWorker(record.workspace)) throw new WorkspaceError("precondition_failed", "Connect the deployment's private mail import worker first.");
      await pair(record, context, true);
    },
    async cancelAttempt(record: MailImportRecord) { await request(record, "/cancel", { revision: record.revision }); },
    status: (record: MailImportRecord) => request(record, "/renew", { revision: record.revision }),
    async apply(record: MailImportRecord, action: NonNullable<MailImportView["pending"]>, context: ExecutionContext) {
      const existing = await request(record, "");
      // Its private retention period can end while the workspace is offline. A new action must never recreate that archive.
      if (existing?.state === "ended") return { ...existing, revision: record.revision };
      const recovering = (action === "run" || action === "retry") && existing?.revision === record.revision && existing.state === "stopped" && existing.reason === "interrupted";
      if (!recovering && existing?.revision === record.revision && existing.state !== "ending") return existing;
      return (await request(record, recovering ? "/resume" : action === "run" || action === "retry" ? "" : "/" + action,
        { revision: record.revision, ...(action === "run" || action === "retry" ? { ...await pair(record, context, false), retryOnly: action === "retry" } : {}) }))!;
    },
  };
}

export type MailImportWorker = ReturnType<typeof importWorker>;
