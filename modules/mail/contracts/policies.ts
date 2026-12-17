import type { EventDefinition } from "@open-workspace/core/event";

/*
 * BP22 Mail core contracts on the native mail engine: aliases, POP/IMAP access policy, spam & virus protection,
 * organization filtering rules, outgoing mail gateway, mandatory legal signatures, personal sender blocking,
 * personalized bulk email (mail merge), outbound/inbound attachment size limits, and inline calendar invitations.
 */

/** Maximum combined outbound attachment size, matching Google Workspace (25 MB). */
export const MAIL_OUTBOUND_ATTACHMENT_LIMIT = 25 * 1024 * 1024;
/** Maximum combined inbound attachment size, matching Google Workspace (50 MB). */
export const MAIL_INBOUND_ATTACHMENT_LIMIT = 50 * 1024 * 1024;

/** Standard EICAR antivirus test signature used for deterministic malware scanning tests. */
export const EICAR_TEST_SIGNATURE = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
/** Standard GTUBE spam test signature used for deterministic spam filter tests. */
export const GTUBE_SPAM_SIGNATURE = "XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-EMAIL*C.34X";
/** Executable attachment extensions blocked when executable attachment protection is enabled. */
export const DANGEROUS_EXTENSIONS = [".exe", ".bat", ".cmd", ".scr", ".pif", ".com", ".vbs"] as const;

export const mailRuleDirections = ["inbound", "outbound", "both"] as const;
export type MailRuleDirection = (typeof mailRuleDirections)[number];

export const mailRuleActionTypes = ["reject", "quarantine", "route", "tag"] as const;
export type MailRuleActionType = (typeof mailRuleActionTypes)[number];

export const mailSpamActions = ["spam", "quarantine", "reject"] as const;
export type MailSpamAction = (typeof mailSpamActions)[number];

export const mailBlockedActions = ["spam", "trash"] as const;
export type MailBlockedAction = (typeof mailBlockedActions)[number];

/** An alias email address that delivers to a primary organization mailbox. */
export interface MailAlias {
  alias: string;
  mailbox: string;
  createdBy: string;
  createdAt: number;
}

/** External client (IMAP / POP / SMTP) access policy and connection details for a mailbox. */
export interface MailProtocolAccess {
  enabled: boolean;
  host?: string;
  port: number;
  security: "tls" | "starttls";
  username?: string;
  guidance: string;
  reason?: string;
}

export interface MailAccessPolicy {
  imapEnabled: boolean;
  popEnabled: boolean;
  imap: MailProtocolAccess;
  pop: MailProtocolAccess;
  smtp: { host?: string; port: number; security: "tls" | "starttls" };
}

/** Organization-wide mail security, attachment size, and mandatory legal signature policy. */
export interface MailSecurityPolicy {
  spamFilterEnabled: boolean;
  spamThreshold: number;
  spamAction: MailSpamAction;
  virusScanEnabled: boolean;
  blockExecutableAttachments: boolean;
  maxOutboundAttachmentBytes: number;
  maxInboundAttachmentBytes: number;
  legalSignature: string;
}

/** Conditions evaluated by an organization mail filtering rule. All specified fields must match. */
export interface MailOrgRuleConditions {
  sender?: string;
  senderDomain?: string;
  recipient?: string;
  subjectContains?: string;
  headerName?: string;
  headerContains?: string;
  hasAttachment?: boolean;
  attachmentNameContains?: string;
}

/** Action applied when an organization mail filtering rule matches a message. */
export interface MailOrgRuleAction {
  type: MailRuleActionType;
  reason?: string;
  routeTo?: string;
  tag?: string;
}

/** An organization-level mail filtering rule evaluated before send or delivery. */
export interface MailOrgRule {
  id: string;
  name: string;
  direction: MailRuleDirection;
  enabled: boolean;
  priority: number;
  conditions: MailOrgRuleConditions;
  action: MailOrgRuleAction;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
}

/** A sender address or @domain personally blocked by a user. */
export interface MailBlockedSender {
  sender: string;
  action: MailBlockedAction;
  createdAt: number;
}

/** Organization-wide outgoing SMTP gateway configuration (never returns the password). */
export interface MailGatewayConfig {
  enabled: boolean;
  host?: string;
  port: number;
  security: "starttls" | "tls" | "none";
  user?: string;
  from?: string;
  fromName?: string;
  hasSecret: boolean;
  ready: boolean;
  reason?: string;
}

/** One recipient row in a personalized bulk email (mail merge). */
export interface MailBulkRecipient {
  address: string;
  fields?: Record<string, string>;
}

/** Per-recipient outcome of a personalized bulk email send. */
export interface MailBulkResultItem {
  address: string;
  subject: string;
  status: "sent" | "failed";
  sendId?: string;
  messageId?: string;
  error?: string;
}

/** Aggregate result of a personalized bulk email batch. */
export interface MailBulkSendOutcome {
  batchId: string;
  mailbox: string;
  total: number;
  sent: number;
  failed: number;
  results: MailBulkResultItem[];
}

/** Metadata for an application-specific password issued for external IMAP/POP/SMTP clients (never carries the secret or hash). */
export interface MailAppPassword {
  id: string;
  name: string;
  prefix: string;
  createdAt: number;
  lastUsedAt?: number;
}

/** One-time creation response carrying the plaintext app password secret once. */
export interface MailAppPasswordCreated {
  appPassword: MailAppPassword;
  secret: string;
}

/** Parsed iCalendar invitation carried by a message, for inline RSVP in Web Mail. */
export interface MailCalendarInvite {
  uid: string;
  method: string;
  summary: string;
  start?: string;
  end?: string;
  location?: string;
  organizer?: string;
  raw: string;
}

/** Substitutes `{{field}}` placeholders in a mail-merge subject or body template. */
export function renderMailMergeTemplate(template: string, fields: Record<string, string> | undefined): string {
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(fields ?? {})) map.set(key.trim().toLowerCase(), value);
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, rawKey: string) => map.get(rawKey.toLowerCase()) ?? "");
}

/** Appends the organization's mandatory legal signature to plain-text body, idempotently. */
export function appendLegalSignatureText(text: string, signature: string): string {
  const footer = signature.trim();
  if (!footer) return text;
  const normalized = text.replace(/\r\n/g, "\n").trimEnd();
  if (normalized.endsWith(footer)) return text;
  return normalized ? `${normalized}\n\n--\n${footer}` : `--\n${footer}`;
}

/** Appends the organization's mandatory legal signature to HTML body, idempotently and resistant to caller-supplied markers. */
export function appendLegalSignatureHtml(html: string, signature: string): string {
  const footer = signature.trim();
  if (!footer) return html;
  const escaped = footer
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\r?\n/g, "<br>");
  const marker = `data-ow-legal-signature="1"`;
  const block = `<hr><div ${marker} style="color:#5e5e5e;font-size:12px;margin-top:12px">${escaped}</div>`;
  const bodyClose = /<\/body>/i.exec(html);
  const beforeEnd = (bodyClose ? html.slice(0, bodyClose.index) : html).trimEnd();
  if (beforeEnd.endsWith(block)) return html;
  // Strip any caller-supplied marker attributes (including inside comments or hidden tags) before appending the canonical footer.
  const cleaned = html.replace(/data-ow-legal-signature\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "data-ow-untrusted-signature=\"0\"");
  return /<\/body>/i.test(cleaned) ? cleaned.replace(/<\/body>/i, `${block}</body>`) : `${cleaned}${block}`;
}

const str = (description: string) => ({ type: "string", description });

export const mailCoreEvents: EventDefinition[] = [
  {
    type: "mail.alias.added", version: 1, resource: "mail.mailbox",
    description: "An administrator added an email alias address pointing to a primary organization mailbox.",
    data: {
      type: "object", required: ["alias", "mailbox"],
      properties: { alias: str("The alias email address."), mailbox: str("The primary mailbox address receiving mail for the alias.") },
    },
  },
  {
    type: "mail.alias.removed", version: 1, resource: "mail.mailbox",
    description: "An administrator removed an email alias address from an organization mailbox.",
    data: {
      type: "object", required: ["alias", "mailbox"],
      properties: { alias: str("The removed alias email address."), mailbox: str("The primary mailbox address it previously routed to.") },
    },
  },
  {
    type: "mail.routing.policy.changed", version: 1,
    description: "An administrator changed external mail or group sending permissions.",
    data: {
      type: "object", required: ["scope", "target"],
      properties: { scope: { type: "string" }, target: { type: "string" } },
    },
  },
  {
    type: "mail.access.policy.changed", version: 1,
    description: "An administrator updated the organization's external POP and IMAP client access policy.",
    data: {
      type: "object", required: ["imapEnabled", "popEnabled"],
      properties: { imapEnabled: { type: "boolean", description: "Whether external IMAP clients are allowed." }, popEnabled: { type: "boolean", description: "Whether external POP clients are allowed." } },
    },
  },
  {
    type: "mail.security.policy.changed", version: 1,
    description: "An administrator updated the organization's mail spam, malware, attachment size, or mandatory legal signature policy.",
    data: {
      type: "object", required: ["spamFilterEnabled", "virusScanEnabled", "maxOutboundAttachmentBytes", "maxInboundAttachmentBytes"],
      properties: {
        spamFilterEnabled: { type: "boolean", description: "Whether spam filtering is enabled." },
        virusScanEnabled: { type: "boolean", description: "Whether infected mail blocking is enabled." },
        maxOutboundAttachmentBytes: { type: "integer", description: "Outbound attachment byte limit." },
        maxInboundAttachmentBytes: { type: "integer", description: "Inbound attachment byte limit." },
        hasLegalSignature: { type: "boolean", description: "Whether an organization legal signature is active." },
      },
    },
  },
  {
    type: "mail.security.blocked", version: 1, resource: "mail.mailbox",
    description: "A message was blocked by the organization's malware scanner, attachment limit, or mail filtering policy.",
    data: {
      type: "object", required: ["mailbox", "direction", "reason"],
      properties: {
        mailbox: str("The mailbox involved."),
        direction: { type: "string", enum: ["inbound", "outbound"], description: "Whether the message was incoming or outgoing." },
        reason: str("Structured reason code for the block."),
        ruleId: str("The filtering rule ID if blocked by an organization rule."),
      },
    },
  },
  {
    type: "mail.security.flagged", version: 1, resource: "mail.mailbox",
    description: "An incoming message was flagged as spam or quarantined by the mail security filter.",
    data: {
      type: "object", required: ["mailbox", "action", "score"],
      properties: {
        mailbox: str("The target mailbox address."),
        action: { type: "string", enum: ["spam", "quarantine", "reject"], description: "Action taken on the flagged message." },
        score: { type: "number", description: "Computed spam score." },
      },
    },
  },
  {
    type: "mail.org.rule.changed", version: 1,
    description: "An administrator created, updated, or deleted an organization mail filtering rule.",
    data: {
      type: "object", required: ["id", "name", "state"],
      properties: {
        id: str("The filtering rule's ID."),
        name: str("The filtering rule's display name."),
        state: { type: "string", enum: ["created", "updated", "deleted"], description: "What happened to the rule." },
        enabled: { type: "boolean", description: "Whether the rule is enabled." },
      },
    },
  },
  {
    type: "mail.gateway.changed", version: 1,
    description: "An administrator changed the organization-wide outgoing SMTP mail gateway configuration.",
    data: {
      type: "object", required: ["enabled"],
      properties: {
        enabled: { type: "boolean", description: "Whether the outgoing SMTP gateway is enabled." },
        host: str("The gateway host name, when set."),
        port: { type: "integer", description: "The gateway port." },
      },
    },
  },
  {
    type: "mail.sender.blocked", version: 1,
    description: "A user added a sender address or domain to their personal blocked senders list.",
    data: {
      type: "object", required: ["user", "sender", "action"],
      properties: { user: str("The user's ID."), sender: str("The blocked sender address or @domain."), action: { type: "string", enum: [...mailBlockedActions], description: "Folder where messages from this sender are routed." } },
    },
  },
  {
    type: "mail.sender.unblocked", version: 1,
    description: "A user removed a sender address or domain from their personal blocked senders list.",
    data: {
      type: "object", required: ["user", "sender"],
      properties: { user: str("The user's ID."), sender: str("The unblocked sender address or @domain.") },
    },
  },
  {
    type: "mail.bulk.sent", version: 1, resource: "mail.mailbox",
    description: "Someone sent a personalized bulk email (mail merge) batch from a mailbox they may send as, delivering individual messages without exposing other recipients.",
    data: {
      type: "object", required: ["mailbox", "batchId", "total", "sent", "failed"],
      properties: {
        mailbox: str("The sending mailbox address."),
        batchId: str("The bulk send batch ID."),
        total: { type: "integer", description: "Total recipients in the batch." },
        sent: { type: "integer", description: "Number of recipients successfully submitted." },
        failed: { type: "integer", description: "Number of recipients that failed." },
      },
    },
  },
  {
    type: "mail.app.password.created", version: 1,
    description: "A member created an application-specific password for external IMAP, POP, or SMTP clients. Never carries the secret or hash.",
    data: {
      type: "object", required: ["id", "user", "name", "prefix"],
      properties: {
        id: str("The app password record ID."),
        user: str("The user ID that owns the app password."),
        name: str("Display label chosen for the external mail client."),
        prefix: str("Non-secret identifying token prefix."),
      },
    },
  },
  {
    type: "mail.app.password.revoked", version: 1,
    description: "A member revoked an application-specific password so external IMAP, POP, or SMTP clients using it can no longer sign in.",
    data: {
      type: "object", required: ["id", "user"],
      properties: {
        id: str("The revoked app password record ID."),
        user: str("The user ID that owns the app password."),
      },
    },
  },
];
