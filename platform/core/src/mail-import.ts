import type { JsonSchema } from "./capability.ts";

/** E8. The Mail module and its optional worker exchange only these states, counters and safe failure codes. */
export const mailImportStates = ["awaiting_source", "ready", "running", "stopped", "complete", "failed", "ended"] as const;
export const mailImportReasons = ["source_unavailable", "target_unavailable", "reconnect", "disk_full", "ambiguous", "interrupted", "worker_unavailable", "copy_failed"] as const;
export type MailImportState = (typeof mailImportStates)[number];
export type MailImportReason = (typeof mailImportReasons)[number];

export interface ImportSourceServer { host: string; port: number; security: "tls" | "starttls" | "none" }
export const importImapProviders = {
  gmail: { host: "imap.gmail.com", scope: "https://mail.google.com/", guide: "https://developers.google.com/workspace/gmail/imap/xoauth2-protocol" },
  microsoft: { host: "outlook.office365.com", scope: "https://outlook.office.com/IMAP.AccessAsUser.All", guide: "https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth" },
} as const;
export type ImportImapProvider = keyof typeof importImapProviders;
export function importImapProvider(server: ImportSourceServer): ImportImapProvider | undefined {
  if (server.security !== "tls" || server.port !== 993) return;
  return (Object.keys(importImapProviders) as ImportImapProvider[]).find(id => importImapProviders[id].host === server.host.toLowerCase());
}
/** Private protocol between Mail and the migration worker; these values never belong in a capability or job view. */
export interface PrivateImportGrant { refresh: string; expiresAt: number; renewAt: number; application: string }
export const mailImportOAuthStart = "/workspace-api/mail/import/authorize";
export interface PrivateImportLogin { id: string; revision: number; login: string; authentication: "password" | "oauth"; credential: string }

export interface ImportFolder {
  folder: string;
  source: number;
  target: number;
  copied: number;
  skipped: number;
  failed: number;
}
export interface MailImportView {
  id: string;
  source: string;
  target: string;
  state: MailImportState;
  privateSource?: true;
  /** The explicitly selected public IMAP service, bound to its standard TLS endpoint. */
  imapProvider?: ImportImapProvider;
  revision: number;
  /** A queued stop or erasure can still be waiting for the native process to drain. */
  pending?: "run" | "retry" | "stop" | "end";
  folders: ImportFolder[];
  /** The workspace task that runs or controls this migration. */
  task?: string;
  reason?: MailImportReason;
  failures: { folder: string; uid: number; size: number; reason: MailImportReason }[];
}

const text: JsonSchema = { type: "string", minLength: 1 };
const id: JsonSchema = { type: "string", pattern: "^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$" };
/** Mail import accepts a dot-atom mailbox and a DNS domain. Never interpret user input as an endpoint. */
export const importAddressPattern = "^[A-Za-z0-9_%+'~-]+(?:\\.[A-Za-z0-9_%+'~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$";
export const importOwnerPattern = "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$";
const address: JsonSchema = { type: "string", minLength: 3, maxLength: 320, pattern: importAddressPattern };
const count: JsonSchema = { type: "integer", minimum: 0 };
const imapProvider: JsonSchema = { type: "string", enum: Object.keys(importImapProviders) };
const sourceServer: JsonSchema = { type: "object", additionalProperties: false, required: ["host", "port", "security"], properties: {
  host: { type: "string", minLength: 1, maxLength: 253, pattern: "^(?:[a-zA-Z0-9.-]+|[a-fA-F0-9:]+|\\[[a-fA-F0-9:]+\\])$" },
  port: { type: "integer", minimum: 1, maximum: 65535 }, security: { type: "string", enum: ["tls", "starttls", "none"] },
} };
const reason: JsonSchema = { type: "string", enum: [...mailImportReasons] };
export const mailImportViewSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "source", "target", "state", "revision", "folders", "failures"],
  properties: {
    id: text, source: text, target: text, state: { type: "string", enum: [...mailImportStates] }, revision: count, privateSource: { type: "boolean", enum: [true] },
    imapProvider, pending: { type: "string", enum: ["run", "retry", "stop", "end"] }, task: text, reason,
    folders: { type: "array", items: { type: "object", additionalProperties: false, required: ["folder", "source", "target", "copied", "skipped", "failed"],
      properties: { folder: text, source: count, target: count, copied: count, skipped: count, failed: count } } },
    failures: { type: "array", items: { type: "object", additionalProperties: false, required: ["folder", "uid", "size", "reason"],
      properties: { folder: text, uid: { type: "integer", minimum: 1 }, size: count, reason } } },
  },
};

/** The source mailbox is an existing sealed Mail binding. An administrator may only request a target on the organization's instance. */
export const mailImportCreateInput: JsonSchema & { type: "object" } = {
  type: "object", additionalProperties: false, required: ["id", "sourceOwner", "source", "target"], properties: {
    id, sourceOwner: { ...text, pattern: importOwnerPattern, maxLength: 128 }, source: address, target: address, sourceServer, imapProvider,
  },
};
export const mailImportIdInput: JsonSchema & { type: "object" } = {
  type: "object", additionalProperties: false, required: ["id"], properties: { id },
};
export const mailImportChangeInput: JsonSchema & { type: "object" } = {
  type: "object", additionalProperties: false, required: ["id", "revision"], properties: { id, revision: count },
};

/** A direct signed-in form supplies an import-only credential. Program-visible task inputs only name the enrollment. */
export const mailImportPrivateSourceRoute = "/workspace-api/mail/import/private-source";
export const mailImportPrivateSourceSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "revision", "login", "authentication", "credential"],
  properties: {
    id, revision: count,
    login: { type: "string", minLength: 1, maxLength: 320, pattern: "^[^\\u0000-\\u001f\\u007f]+$" },
    authentication: { type: "string", enum: ["password", "oauth"] },
    credential: { type: "string", minLength: 1, maxLength: 8192 },
  },
} as const;

/** A member supplies only the addresses and IMAP endpoint. The server derives identity and verifies the target binding. */
export interface PersonalMailImport { id: string; source: string; target: string; sourceServer: ImportSourceServer; imapProvider?: ImportImapProvider }
export const personalImportCreateInput = {
  type: "object", additionalProperties: false, required: ["id", "source", "target", "sourceServer"],
  properties: { id, source: address, target: address, sourceServer, imapProvider },
} satisfies JsonSchema & { type: "object" };

/** The destination is explicit on every request so delegated programs may be limited to this mailbox alone. */
export const personalImportListInput = {
  type: "object", additionalProperties: false, required: ["target"], properties: { target: address },
} satisfies JsonSchema & { type: "object" };
export const personalImportChangeInput = {
  type: "object", additionalProperties: false, required: ["id", "revision", "target"], properties: { id, revision: count, target: address },
} satisfies JsonSchema & { type: "object" };

export const mailPersonalImportPrivateSourceRoute = "/workspace-api/mail/import/personal/private-source";
