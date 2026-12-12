import { WorkspaceError } from "@open-workspace/core/errors";
import type { OrganizationMailServer } from "@open-workspace/server-core/outbound-mail";
import type { SelfHostedMailBackend } from "./providers/backend.ts";
import { nativeClient } from "./providers/native.ts";
import type { MailSettings, NativeMailConnection } from "./settings.ts";

/*
 * The organization's native mail server (`open-workspace-mail`, decision 0105) as the way the workspace's own mail
 * leaves (E1; K3): what Mail registers with `OUTBOUND_MAIL`, whose provider decides whether an organization's mail
 * goes this way and from which address, and hands each message here.
 */

const MODULE = "mail";

/** Whether a host is a name a DNS record can name: not an IP literal, not this machine. */
const isDnsName = (host: string) => /[a-z]/i.test(host) && !host.includes(":") && !/^(localhost|.*\.localhost)$/i.test(host) && /\./.test(host);

/** Generic `OUTBOUND_MAIL` adapter over any `SelfHostedMailBackend` (`native`, decision 0105). */
export function selfHostedOutbound(backend: SelfHostedMailBackend, hostOf?: (workspace: string) => Promise<string | undefined>): OrganizationMailServer {
  return {
    module: MODULE,
    async state(workspace) {
      const status = await backend.state(workspace);
      if (!status.ready) return { ready: false, reason: status.reason ?? "The organization's mail server is not ready." };
      const host = (await hostOf?.(workspace))?.replace(/^\[|\]$/g, "");
      return { ready: true, ...(host && isDnsName(host) ? { host } : {}) };
    },
    async submit(workspace, message) {
      const client = await backend.client(workspace);
      try {
        await client.submitOwn({
          from: message.from, to: message.to, subject: message.subject, text: message.text,
          ...(message.language ? { language: message.language } : {}), ...(message.calendar ? { calendar: message.calendar } : {}),
        });
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "unavailable") throw new Error(error.message);
        throw error;
      }
    },
    async records(workspace, domain) {
      const client = await backend.client(workspace);
      return (await client.dkimRecords(domain)).map((record) => ({ purpose: "dkim" as const, type: "TXT" as const, name: `${record.selector}._domainkey.${domain}`, value: record.value }));
    },
  };
}

export interface NativeRoute {
  connection(workspace: string): Promise<NativeMailConnection | { reason: string } | undefined>;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const NO_MAIL_SERVER_REASON =
  "The organization has no mail server: an administrator configures the native mail service in Admin › Apps › Mail.";

export function nativeOutbound(route: NativeRoute): OrganizationMailServer {
  const options = { ...(route.fetch ? { fetch: route.fetch } : {}), ...(route.timeoutMs ? { timeoutMs: route.timeoutMs } : {}) };
  async function client(workspace: string) {
    const connection = await route.connection(workspace);
    if (!connection) throw new WorkspaceError("not_configured", NO_MAIL_SERVER_REASON);
    if ("reason" in connection) throw new WorkspaceError("not_configured", connection.reason);
    return { connection, native: nativeClient(connection, { ...options, workspace }) };
  }
  return {
    module: MODULE,
    async state(workspace) {
      const connection = await route.connection(workspace);
      if (!connection) return { ready: false, reason: NO_MAIL_SERVER_REASON };
      if ("reason" in connection) return { ready: false, reason: connection.reason };
      try {
        const health = await nativeClient(connection, { ...options, workspace }).healthz();
        if (!health.ok) return { ready: false, reason: "The native mail server reported that it is not ready." };
      } catch (error) {
        return { ready: false, reason: `The organization's native mail server does not answer: ${(error as Error).message}` };
      }
      if (connection.url.startsWith("unix://")) return { ready: true };
      const host = new URL(connection.url).hostname.replace(/^\[|\]$/g, "");
      return { ready: true, ...(isDnsName(host) ? { host } : {}) };
    },
    async submit(workspace, message) {
      const { native } = await client(workspace);
      try {
        await native.submitOwn({
          from: message.from, to: message.to, subject: message.subject, text: message.text,
          ...(message.language ? { language: message.language } : {}), ...(message.calendar ? { calendar: message.calendar } : {}),
        });
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "unavailable") throw new Error(error.message);
        throw error;
      }
    },
    async records(workspace, domain) {
      const { native } = await client(workspace);
      return (await native.dkimRecords(domain)).map((record) => ({ purpose: "dkim" as const, type: "TXT" as const, name: `${record.selector}._domainkey.${domain}`, value: record.value }));
    },
  };
}

export function dynamicSelfHostedOutbound(input: {
  settings: MailSettings;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): OrganizationMailServer {
  return nativeOutbound({
    connection: (workspace) => input.settings.nativeConnection(workspace),
    ...(input.fetch ? { fetch: input.fetch } : {}),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
  });
}
