import { WorkspaceError } from "@open-workspace/core/errors";
import type { OrganizationMailServer } from "@open-workspace/server-core/outbound-mail";
import { stalwartClient, type StalwartConnection } from "./providers/stalwart.ts";

/*
 * The organization's own Stalwart as the way the workspace's own mail leaves (E1; K3, the owner's decision of
 * 2026-11-25): what Mail registers with `OUTBOUND_MAIL`, whose provider decides whether an organization's mail goes
 * this way and from which address, and hands each message here. Mail names the port and never the module behind it.
 *
 * - `state` is ready where the organization's instance is configured and answers; otherwise it says why, as Admin ›
 *   Apps › Mail would (not configured, an address or secret missing, not answering).
 * - `submit` submits through JMAP from the account at the sender's address (stalwart.ts, `submitOwn`). A refusal that
 *   will not change stays a WorkspaceError, which the sender gives up on; an instance that does not answer, or one
 *   that refuses for now, is a plain Error, which the sender's task tries again later.
 * - `records` gives the DKIM keys the instance signs the sender's domain with. SPF is the sender's, from `host`.
 */

const NAME = "Stalwart";
const MODULE = "mail";

export interface StalwartRoute {
  connection(workspace: string): Promise<StalwartConnection | { reason: string } | undefined>;
  /** Replaces the platform's fetch and the time a call may take, for tests. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Whether a host is a name a DNS record can name: not an IP literal, not this machine. */
const isDnsName = (host: string) => /[a-z]/i.test(host) && !host.includes(":") && !/^(localhost|.*\.localhost)$/i.test(host) && /\./.test(host);

export function stalwartOutbound(route: StalwartRoute): OrganizationMailServer {
  const options = { ...(route.fetch ? { fetch: route.fetch } : {}), ...(route.timeoutMs ? { timeoutMs: route.timeoutMs } : {}) };
  async function client(workspace: string) {
    const connection = await route.connection(workspace);
    if (!connection) throw new WorkspaceError("not_configured", "The organization has no mail server: an administrator connects its Stalwart in Admin › Apps › Mail.");
    if ("reason" in connection) throw new WorkspaceError("not_configured", connection.reason);
    return { connection, stalwart: stalwartClient(connection, options) };
  }
  return {
    module: MODULE,
    async state(workspace) {
      const connection = await route.connection(workspace);
      if (!connection) return { ready: false, reason: "The organization has no mail server: an administrator connects its Stalwart in Admin › Apps › Mail." };
      if ("reason" in connection) return { ready: false, reason: connection.reason };
      try {
        await stalwartClient(connection, options).domains();
      } catch (error) {
        return { ready: false, reason: `The organization's ${NAME} does not answer: ${(error as Error).message}` };
      }
      // The host names the server in the SPF record the sender's domain needs; an address on this machine names none.
      const host = new URL(connection.url).hostname.replace(/^\[|\]$/g, "");
      return { ready: true, ...(isDnsName(host) ? { host } : {}) };
    },
    async submit(workspace, message) {
      const { stalwart } = await client(workspace);
      try {
        await stalwart.submitOwn({
          from: message.from, to: message.to, subject: message.subject, text: message.text,
          ...(message.language ? { language: message.language } : {}), ...(message.calendar ? { calendar: message.calendar } : {}),
        });
      } catch (error) {
        // Not answering, or answering with an error of its own, may pass: the sender tries again later.
        if (error instanceof WorkspaceError && error.code === "unavailable") throw new Error(error.message);
        throw error;
      }
    },
    async records(workspace, domain) {
      const { stalwart } = await client(workspace);
      return (await stalwart.dkimRecords(domain)).map((record) => ({ purpose: "dkim" as const, type: "TXT" as const, name: `${record.selector}._domainkey.${domain}`, value: record.value }));
    },
  };
}
