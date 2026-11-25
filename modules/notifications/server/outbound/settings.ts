import type { ConfigScope, ConfigValue } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { mailRoutes } from "@open-workspace/core/notification";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

/*
 * How an organization's own mail leaves (K3, the owner's decision of 2026-11-25), as its administrators set it in
 * Admin › Apps › Workspace mail. A deployment may set any of them for every organization by its variables
 * (WORKSPACE_OUTBOUND_…), and an organization changes what it may. The relay's password is a secret: written, never
 * read back through any way in. Nothing is sent until a way is chosen; port 587 with STARTTLS is the submission port
 * RFC 6409 and RFC 8314 name, and what Google Workspace's SMTP relay service and Microsoft 365's both take.
 */

const organization = { scopes: ["organization"] as ConfigScope[], version: 1, effect: "live" as const };
const ADDRESS = /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:"]+$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$|^\[[0-9a-f:.]+\]$/i;

const address = (value: ConfigValue) => {
  const text = String(value).trim().toLowerCase();
  if (text && !ADDRESS.test(text)) throw new WorkspaceError("invalid_input", "The sender's address is an email address, such as no-reply@example.com.");
  return text;
};
const host = (value: ConfigValue) => {
  const text = String(value).trim().toLowerCase();
  if (text && !HOST.test(text)) throw new WorkspaceError("invalid_input", "The relay's host is a name such as smtp.example.com, without a scheme or a port.");
  return text;
};

export const outboundSettings: ServerConfigDefinition[] = [
  { ...organization, key: "outbound.route", type: "enum", options: [...mailRoutes], default: "off", label: "How the workspace sends mail",
    description: "How the mail the workspace sends of its own accord leaves: invitations, notification mail, notices. off sends nothing; server sends through the organization's own mail server, where the Mail app runs one; smtp sends through an outside SMTP relay, set below." },
  { ...organization, key: "outbound.from.address", type: "string", label: "Sender's address", normalize: address,
    description: "The address the workspace's mail is from. Left empty, no-reply at the organization's primary domain: the domain it verified first. It should be at a domain the organization verified, with the DNS records this page lists." },
  { ...organization, key: "outbound.from.name", type: "string", label: "Sender's name",
    description: "The name the workspace's mail is from, as mail programs show it. Left empty, the organization's name." },
  { ...organization, key: "outbound.smtp.host", type: "string", label: "SMTP relay's host", normalize: host,
    description: "The relay the workspace hands its mail to, such as smtp-relay.gmail.com for Google Workspace's SMTP relay service or smtp.office365.com for Microsoft 365." },
  { ...organization, key: "outbound.smtp.port", type: "integer", default: 587, minimum: 1, maximum: 65535, label: "SMTP relay's port",
    description: "587 for submission with STARTTLS, 465 for TLS from the start (RFC 8314)." },
  { ...organization, key: "outbound.smtp.security", type: "enum", options: ["starttls", "tls", "none"], default: "starttls", label: "SMTP relay's security",
    description: "starttls secures the connection after it opens (port 587), tls from the start (port 465). none is taken only for a relay on the workspace's own machine, since the password would travel in the clear." },
  { ...organization, key: "outbound.smtp.user", type: "string", label: "SMTP relay's user name",
    description: "The account the workspace signs in to the relay as, usually an address. Left empty, it does not sign in, for a relay that takes mail by the server's address." },
  { ...organization, key: "outbound.smtp.password", type: "secret", label: "SMTP relay's password",
    description: "The password or app password of that account. Kept sealed on the server; it never reaches the page or a log." },
];
