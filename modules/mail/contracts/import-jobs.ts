import type { EventDefinition } from "@open-workspace/core/event";
import type { MailSecurity } from "./index.ts";

/*
 * BP23: Mail import jobs (MIG-001 to MIG-005).
 * Bulk organization IMAP migrations (<100-person wizard) and member self-service personal imports (IMAP, MBOX, EML),
 * with per-mailbox folder/label progress, idempotent resumption, partial error reporting, and zero credential exposure.
 */

export const MAIL_IMPORT_MAX_MAILBOXES = 100;
export const MAIL_IMPORT_MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
export const MAIL_IMPORT_MAX_MESSAGE_BYTES = 50 * 1024 * 1024;
export const MAIL_IMPORT_MAX_MESSAGES_PER_ITEM = 5_000;
export const MAIL_IMPORT_MAX_ACTIVE_JOBS_PER_ORG = 5;
export const MAIL_IMPORT_MAX_ERRORS_PER_ITEM = 100;

export const mailImportScopes = ["organization", "personal"] as const;
export type MailImportScope = (typeof mailImportScopes)[number];

export const mailImportSourceKinds = ["imap", "mbox", "eml"] as const;
export type MailImportSourceKind = (typeof mailImportSourceKinds)[number];

export const mailImportProviderPresets = ["gmail", "microsoft", "imap"] as const;
export type MailImportProviderPreset = (typeof mailImportProviderPresets)[number];

export const mailImportJobStates = ["queued", "running", "paused", "completed", "completed_with_errors", "failed", "cancelled"] as const;
export type MailImportJobState = (typeof mailImportJobStates)[number];

export const mailImportItemStates = ["pending", "running", "completed", "completed_with_errors", "failed", "cancelled"] as const;
export type MailImportItemState = (typeof mailImportItemStates)[number];

export const MAIL_IMPORT_PRESET_SERVERS: Record<Exclude<MailImportProviderPreset, "imap">, { host: string; port: number; security: MailSecurity }> = {
  gmail: { host: "imap.gmail.com", port: 993, security: "tls" },
  microsoft: { host: "outlook.office365.com", port: 993, security: "tls" },
};

export interface MailImportFolderProgress {
  sourceFolder: string;
  targetFolder: string;
  total: number;
  copied: number;
  skipped: number;
  failed: number;
}

export interface MailImportItemError {
  folder?: string;
  uid?: number;
  messageId?: string;
  code: string;
  message: string;
}

/** Public view of one mailbox item in a mail import job. Never carries credentials, secret refs, or message bodies. */
export interface MailImportItemView {
  id: string;
  jobId: string;
  sourceAddress: string;
  sourceUser: string;
  targetAddress: string;
  targetUser: string;
  state: MailImportItemState;
  hasCredentials: boolean;
  folders: MailImportFolderProgress[];
  messagesCopied: number;
  messagesSkipped: number;
  messagesFailed: number;
  errors: MailImportItemError[];
  lastError?: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}

/** Public view of a mail import job. Never carries credentials, secret refs, or message content. */
export interface MailImportJobView {
  id: string;
  scope: MailImportScope;
  sourceKind: MailImportSourceKind;
  provider?: MailImportProviderPreset;
  name: string;
  ownerId: string;
  createdBy: string;
  sourceHost?: string;
  sourcePort?: number;
  sourceSecurity?: MailSecurity;
  folderMap: Record<string, string>;
  state: MailImportJobState;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  messagesCopied: number;
  messagesSkipped: number;
  messagesFailed: number;
  error?: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  items?: MailImportItemView[];
}

export interface MailImportPersonalListResult {
  enabled: boolean;
  disabledReason?: string;
  jobs: MailImportJobView[];
}

export interface ParsedMailboxMapping {
  sourceAddress: string;
  targetAddress: string;
  sourceUser: string;
  password?: string;
}

/** Sanitizes an imported folder/label name by stripping ASCII control characters, collapsing whitespace, and capping length. */
export function sanitizeFolderName(raw: string | undefined): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = (raw ?? "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
  return cleaned || "INBOX";
}

/**
 * Parses CSV lines of `sourceAddress,targetAddress[,sourceUser[,password]]` for the <100-person migration wizard.
 * Skips blank lines and an optional header row starting with `source`.
 */
export function parseMailboxMappingCsv(csv: string): ParsedMailboxMapping[] {
  const rows: ParsedMailboxMapping[] = [];
  for (const rawLine of csv.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const cols = splitCsvRow(line).map((cell) => cell.trim());
    if (cols.length < 2) continue;
    const first = cols[0].toLowerCase();
    if (rows.length === 0 && (first === "source" || first === "sourceemail" || first === "source_email" || first === "sourceaddress" || first === "source_address")) continue;
    const sourceAddress = cols[0].toLowerCase();
    const targetAddress = cols[1].toLowerCase();
    const sourceUser = (cols[2] || sourceAddress).trim();
    const password = cols[3] ? cols[3] : undefined;
    rows.push({ sourceAddress, targetAddress, sourceUser, ...(password ? { password } : {}) });
  }
  return rows;
}

function splitCsvRow(line: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { current += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else current += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      result.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

const jobEventData = {
  type: "object" as const,
  additionalProperties: false,
  required: ["jobId", "scope", "sourceKind", "state", "totalItems", "completedItems", "failedItems", "messagesCopied", "messagesSkipped", "messagesFailed"],
  properties: {
    jobId: str("The mail import job ID."),
    scope: { type: "string", enum: [...mailImportScopes], description: "Whether this is an organization bulk migration or a personal member import." },
    sourceKind: { type: "string", enum: [...mailImportSourceKinds], description: "The source format or protocol: imap, mbox, or eml." },
    state: { type: "string", enum: [...mailImportJobStates], description: "The current state of the import job." },
    totalItems: int("Total number of mailbox items in the job."),
    completedItems: int("Number of completed mailbox items."),
    failedItems: int("Number of failed mailbox items."),
    messagesCopied: int("Total messages copied so far."),
    messagesSkipped: int("Total duplicate messages skipped so far."),
    messagesFailed: int("Total messages that failed to import."),
  },
};

/** BP23 declared events for mail import jobs. Never carry credentials or message content. */
export const mailImportJobEvents: EventDefinition[] = [
  {
    type: "mail.import.job.created", version: 1,
    description: "An administrator or member created a mail import job. Carries only identifiers, scope, source kind, and aggregate counts.",
    data: jobEventData,
  },
  {
    type: "mail.import.job.updated", version: 1,
    description: "A mail import job updated its progress, started running, or retried failed items. Carries no credentials or message content.",
    data: jobEventData,
  },
  {
    type: "mail.import.job.completed", version: 1,
    description: "A mail import job finished copying messages (either cleanly or with partial message errors). Carries only aggregate counts.",
    data: jobEventData,
  },
  {
    type: "mail.import.job.failed", version: 1,
    description: "A mail import job failed to complete due to a source or target error. Carries no credentials or message content.",
    data: jobEventData,
  },
  {
    type: "mail.import.job.cancelled", version: 1,
    description: "A mail import job was cancelled and its sealed source credentials were erased.",
    data: jobEventData,
  },
];
