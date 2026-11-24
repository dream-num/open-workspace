import type { ConfigDefinition, ConfigValue } from "@open-workspace/core/configuration";
import type { MailMode } from "@open-workspace/mail-contracts";
import type { StalwartConnection } from "./providers/stalwart.ts";

/*
 * Mail's settings and secrets (MAIL-003, CFG-05): whether this deployment offers self-hosted mail, and for each
 * organization its mode, where its Stalwart instance is reached and the administrator the workspace signs in as. The
 * deployment sets them with WORKSPACE_MAIL_…; `open-workspace start` sets the test mode's from the local test it finds
 * in the data directory (apps/server/bin/mail.mjs). An organization's administrators connect an instance of their own
 * in Admin › Apps › Mail. The secret is written and never read back through any way in.
 */

const setting = (definition: Omit<ConfigDefinition, "version" | "scopes" | "effect"> & Partial<Pick<ConfigDefinition, "scopes" | "effect">>): ConfigDefinition =>
  ({ version: 1, scopes: ["organization"], effect: "live", ...definition });

export const mailSettings: ConfigDefinition[] = [
  setting({ key: "mail.selfHosted", type: "boolean", default: true, scopes: [], label: "Self-hosted mail",
    description: "Whether this deployment offers mail on a Stalwart instance of each organization's own (decision 0027). Turned off, Mail connects no instance and says so; the mailboxes people already have elsewhere come with E3." }),
  setting({ key: "mail.stalwart.mode", type: "enum", options: ["off", "test", "connected"], default: "off", label: "Mail server",
    description: "Off; the local test on the workspace's own machine, for the demonstration domain openworkspace.test only (`open-workspace add mail --test`); or an instance of the organization's own, connected over the network." }),
  setting({ key: "mail.stalwart.url", type: "url", label: "Mail server address",
    description: "Where the workspace's server reaches the organization's Stalwart instance, such as https://mail.example.com. In test mode an address on this machine; otherwise HTTPS, since the connection carries the administrator's credentials (MAIL-063)." }),
  setting({ key: "mail.stalwart.user", type: "string", default: "admin", label: "Mail server administrator",
    description: "The Stalwart administrator the workspace signs in as. It manages the organization's accounts and domains, and acts for each person in their own mailbox with Stalwart's master login; people never sign in to Stalwart through the workspace." }),
  setting({ key: "mail.stalwart.secret", type: "secret", label: "Mail server administrator's secret",
    description: "The administrator's password. Kept sealed on the server; it never reaches the page or a log." }),
];

/** How a module reads a setting for an organization. */
export interface SettingsReader {
  value<T extends ConfigValue>(key: string, at: { organization: string }): Promise<T | undefined>;
  secret(key: string, at: { organization: string }): Promise<string | undefined>;
}

const defaults = new Map(mailSettings.map((definition) => [definition.key, definition.default]));
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Why an address may not be used in a mode, or nothing when it may (MAIL-011, MAIL-063). */
export function addressProblem(mode: MailMode, url: string): string | undefined {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return `${url} is not an address.`; }
  if (!["http:", "https:"].includes(parsed.protocol)) return "The mail server is reached over HTTP or HTTPS.";
  const local = LOOPBACK.has(parsed.hostname);
  if (mode === "test" && !local) return "The local test listens only on this machine: its address is 127.0.0.1 or localhost.";
  if (mode === "connected" && !local && parsed.protocol !== "https:") return "An instance on another machine is reached over HTTPS, since the connection carries the administrator's credentials.";
  return undefined;
}

export function mailSettingsOf(reader: SettingsReader) {
  const value = async <T extends ConfigValue>(workspace: string, key: string) =>
    (await reader.value<T>(key, { organization: workspace })) ?? defaults.get(key) as T;
  const selfHosted = (workspace: string) => value<boolean>(workspace, "mail.selfHosted");
  async function mode(workspace: string): Promise<MailMode> {
    if (!await selfHosted(workspace)) return "off";
    return value<MailMode>(workspace, "mail.stalwart.mode");
  }
  return {
    selfHosted, mode,
    /** The address the instance is reached at, which an administrator may see. */
    address: (workspace: string): Promise<string | undefined> => value<string>(workspace, "mail.stalwart.url"),
    /** The organization's instance, or why it cannot be reached, or nothing when mail is off. */
    async connection(workspace: string): Promise<StalwartConnection | { reason: string } | undefined> {
      const current = await mode(workspace);
      if (current === "off") return undefined;
      const url: string | undefined = await value<string>(workspace, "mail.stalwart.url");
      const secret = await reader.secret("mail.stalwart.secret", { organization: workspace });
      if (!url || !secret) return { reason: "The mail server's address or its administrator's secret is not set. An administrator sets them in Admin › Apps › Mail." };
      const problem = addressProblem(current, url);
      if (problem) return { reason: problem };
      return { url: url.replace(/\/+$/, ""), user: await value<string>(workspace, "mail.stalwart.user"), secret };
    },
  };
}
export type MailSettings = ReturnType<typeof mailSettingsOf>;
