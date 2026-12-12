import type { ExecutionContext } from "@open-workspace/core/context";
import { mailImportReasons, type ImportSourceServer, type PrivateImportGrant, type PrivateImportLogin, type MailImportReason, type MailImportState, type MailImportView } from "@open-workspace/core/mail-import";
import { WorkspaceError } from "@open-workspace/core/errors";
import { RetryLater } from "@open-workspace/server-core/tasks";
import type { MailAccounts, MailCredentials } from "./accounts.ts";
import type { MailImportRecord } from "./repository.ts";
import type { SelfHostedMailboxClient } from "./providers/backend.ts";
import { imapSession } from "./providers/imap-client.ts";
import { nativeClient } from "./providers/native.ts";
import { hostAllowed, isLoopback, type MailSettings } from "./settings.ts";

export interface RemoteImport { revision: number; state: Exclude<MailImportState, "ready"> | "ending"; reason?: MailImportReason; folders?: MailImportView["folders"]; failures?: MailImportView["failures"] }

export function importWorker(
  settings: MailSettings,
  credentials: MailCredentials,
  allowImap: (context: ExecutionContext, provider: "imap") => Promise<void>,
  oauth?: MailAccounts["importOAuth"],
  checkProviderLogin?: (server: ImportSourceServer, user: string, token: string) => Promise<void>,
  clientOf?: (workspace: string) => Promise<SelfHostedMailboxClient>,
) {
  async function verifyHost(record: MailImportRecord, context: ExecutionContext, server: ImportSourceServer) {
    await allowImap(context, "imap");
    if (!hostAllowed(server.host, await settings.imapServers(record.workspace)) || server.security === "none" && !isLoopback(server.host)) {
      throw new WorkspaceError("forbidden", "Choose an allowed IMAP host with a protected connection.");
    }
  }
  async function resolveClient(workspace: string): Promise<SelfHostedMailboxClient> {
    if (clientOf) {
      try {
        return await clientOf(workspace);
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "not_configured") {
          throw new WorkspaceError("precondition_failed", "Connect the organization's mail server first.");
        }
        throw error;
      }
    }
    const connection = await settings.nativeConnection(workspace);
    if (!connection || "reason" in connection) throw new WorkspaceError("precondition_failed", "Connect the organization's mail server first.");
    return nativeClient(connection, { workspace });
  }
  async function targetOf(record: MailImportRecord) {
    const client = await resolveClient(record.workspace);
    if (!(await client.accounts()).some(account => account.address === record.target)) {
      throw new WorkspaceError("not_found", "Select an existing mailbox on the organization's mail server.");
    }
    return client.importTarget(record.target);
  }
  async function pair(record: MailImportRecord, context: ExecutionContext, test: boolean) {
    if (record.sourceServer) {
      await verifyHost(record, context, record.sourceServer);
      return { target: await targetOf(record), sourceVersion: record.sourceVersion };
    }
    await allowImap(context, "imap");
    const { binding, secret } = await credentials.imap(record.workspace, { owner: record.sourceOwner, address: record.source });
    if (binding.provider !== "imap" || binding.kind && binding.kind !== "personal" || !binding.server) {
      throw new WorkspaceError("precondition_failed", "Select a connected personal IMAP mailbox.");
    }
    if (!hostAllowed(binding.server.imap.host, await settings.imapServers(record.workspace))) {
      throw new WorkspaceError("forbidden", "The source is outside the organization's allowed IMAP hosts.");
    }
    const target = await targetOf(record);
    if (test) await (await imapSession(binding.server.imap, binding.server.user, secret)).logout();
    return { source: { server: binding.server.imap, user: binding.server.user, ...(typeof secret === "string" ? { password: secret } : { token: secret.token }) }, target };
  }
  async function transport(record: MailImportRecord, path: string, body?: object): Promise<Response | undefined> {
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
    if (response.status === 409) throw new WorkspaceError("conflict", "The private import changed. Read its current status.");
    if (response.status === 429) throw new RetryLater("The mail import worker is busy.", 2_000);
    if (!response.ok) throw new WorkspaceError("unavailable", "The private mail import worker refused the request.");
    return response;
  }
  async function request(record: MailImportRecord, path: string, body?: object): Promise<RemoteImport | undefined> {
    const response = await transport(record, path, body);
    if (!response) return;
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
    async renew(record: MailImportRecord, context: ExecutionContext, force = false) {
      if (!record.renewableSource || !record.imapProvider || !record.sourceServer || !record.sourceVersion || !oauth) return Infinity;
      await verifyHost(record, context, record.sourceServer);
      const at = { revision: record.revision, sourceVersion: record.sourceVersion };
      const response = await transport(record, "/grant", { ...at, force });
      const selected = await response!.json() as { claim?: string; refresh?: string; application?: string; renewAt?: number; reconnect?: boolean };
      if (selected.reconnect) throw new ImportGrantRefused();
      if (typeof selected.renewAt === "number") return selected.renewAt;
      if (!selected.claim || !selected.refresh || !selected.application) throw new WorkspaceError("unavailable", "The migration worker could not select an IMAP authorization.");
      const version = { ...at, claim: selected.claim };
      let renewed;
      try {
        renewed = await oauth.refresh(record.workspace, record.imapProvider, { refresh: selected.refresh, application: selected.application });
      } catch (failure) {
        const revoked = failure instanceof WorkspaceError && ["precondition_failed", "not_configured"].includes(failure.code);
        await transport(record, "/refresh", { ...version, revoked });
        if (revoked) throw new ImportGrantRefused();
        throw new RetryLater("The source authorization service is unavailable.", 5_000, { unavailable: true });
      }
      const { access, ...grant } = renewed;
      await transport(record, "/refresh", { ...version, access, grant });
      return grant.renewAt;
    },
    async privateLogin(record: MailImportRecord, context: ExecutionContext, input: PrivateImportLogin, version: string, replay = false, grant?: PrivateImportGrant) {
      if (!record.sourceServer) throw new WorkspaceError("conflict", "This import uses an existing personal connection.");
      await verifyHost(record, context, record.sourceServer);
      const secret = input.authentication === "oauth" ? { token: input.credential } : input.credential;
      try {
        if (record.imapProvider && checkProviderLogin && typeof secret !== "string") await checkProviderLogin(record.sourceServer, input.login, secret.token);
        else await (await imapSession(record.sourceServer, input.login, secret)).logout();
      }
      catch { throw new WorkspaceError("invalid_input", "The source did not accept the private sign-in."); }
      await targetOf(record);
      await request(record, replay ? "/match" : "/source", { revision: input.revision + 1, sourceVersion: version, source: { server: record.sourceServer, user: input.login, ...(grant && { grant }),
        ...(typeof secret === "string" ? { password: secret } : { token: secret.token }) } });
    },
    async discardSource(record: MailImportRecord, version: string) {
      await request(record, "/discard", { revision: record.revision + 1, sourceVersion: version });
    },
    async cancelAttempt(record: MailImportRecord) { await request(record, "/cancel", { revision: record.revision }); },
    status: (record: MailImportRecord) => request(record, "/renew", { revision: record.revision }),
    async apply(record: MailImportRecord, action: NonNullable<MailImportView["pending"]>, context: ExecutionContext, recheck?: () => Promise<void>, renewed = false) {
      const existing = await request(record, "");
      // Its private retention period can end while the workspace is offline. A new action must never recreate that archive.
      if (existing?.state === "ended") return { ...existing, revision: record.revision };
      const recovering = (action === "run" || action === "retry") && existing?.revision === record.revision && ((existing.state === "stopped" && existing.reason === "interrupted") || (renewed && existing.state === "failed" && existing.reason === "reconnect"));
      // Enrollment and an overlapping End can reach the private worker in either order at one revision.
      // Only a genuinely ended result satisfies erasure.
      if (action !== "end" && !recovering && existing?.revision === record.revision && existing.state !== "ending") return existing;
      const copying = action === "run" || action === "retry";
      const accounts = copying ? await pair(record, context, false) : undefined;
      if (copying) await recheck?.();
      return (await request(record, recovering ? "/resume" : action === "run" || action === "retry" ? "" : "/" + action,
        { revision: record.revision, ...(accounts && { ...accounts, retryOnly: action === "retry" }) }))!;
    },
  };
}

export class ImportGrantRefused extends Error {}
export type MailImportWorker = ReturnType<typeof importWorker>;
