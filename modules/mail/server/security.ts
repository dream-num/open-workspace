import {
  DANGEROUS_EXTENSIONS, EICAR_TEST_SIGNATURE, GTUBE_SPAM_SIGNATURE,
  type MailSpamAction,
} from "@open-workspace/mail-contracts";
import type { MailBlockedSenderRecord, MailOrgRuleRecord } from "./repository.ts";

/*
 * Mail security and filtering pipeline (BP22): deterministic malware scanning (EICAR + executable attachments),
 * spam scoring & quarantine/spam routing (GTUBE + headers + spam phrases), organization filtering rules,
 * and personal blocked-sender matching. Runs on both outbound send and inbound delivery without leaking message content.
 */

export interface MalwareScanResult {
  clean: boolean;
  code?: "INFECTED_ATTACHMENT" | "MALWARE_DETECTED" | "EXECUTABLE_ATTACHMENT_BLOCKED";
  reason?: string;
  attachment?: string;
}

const containsEicar = (value: string) => value.includes(EICAR_TEST_SIGNATURE);

/** Extracts candidate normalized filenames (pre-NUL and control-char stripped, trailing dots/spaces removed). */
function dangerousFilename(rawName: string): boolean {
  const candidates = new Set<string>();
  const beforeNul = rawName.split("\u0000")[0] ?? "";
  for (const part of [rawName, beforeNul]) {
    const cleaned = part.replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/[. ]+$/g, "").toLowerCase();
    if (cleaned) candidates.add(cleaned);
  }
  for (const candidate of candidates) {
    if (DANGEROUS_EXTENSIONS.some((ext) => candidate.endsWith(ext))) return true;
  }
  return false;
}

/** Scans message body and attachments for malware signatures (including EICAR) and blocked executable extensions. */
export function scanForMalware(
  input: { text?: string; html?: string; attachments?: { name: string; bytes?: Uint8Array }[] },
  policy: { virusScanEnabled: boolean; blockExecutableAttachments: boolean },
): MalwareScanResult {
  if (policy.virusScanEnabled) {
    if (input.text && containsEicar(input.text)) {
      return { clean: false, code: "MALWARE_DETECTED", reason: "Infected mail content detected (EICAR malware signature)." };
    }
    if (input.html && containsEicar(input.html)) {
      return { clean: false, code: "MALWARE_DETECTED", reason: "Infected HTML content detected (EICAR malware signature)." };
    }
  }
  for (const file of input.attachments ?? []) {
    if (policy.blockExecutableAttachments && dangerousFilename(file.name)) {
      return {
        clean: false,
        code: "EXECUTABLE_ATTACHMENT_BLOCKED",
        reason: `Attachment "${file.name}" has a blocked executable extension.`,
        attachment: file.name,
      };
    }
    if (policy.virusScanEnabled && file.bytes) {
      const asText = Buffer.from(file.bytes).toString("latin1");
      if (containsEicar(asText)) {
        return {
          clean: false,
          code: "INFECTED_ATTACHMENT",
          reason: `Infected attachment "${file.name}" blocked (EICAR malware signature).`,
          attachment: file.name,
        };
      }
    }
  }
  return { clean: true };
}

export interface SpamEvaluation {
  spam: boolean;
  score: number;
  reasons: string[];
  action?: MailSpamAction;
}

const SPAM_PHRASES = [
  "free money now",
  "click here to claim prize",
  "urgent wire transfer",
  "act now limited time offer",
  "you have won a lottery",
];

/** Scores an incoming message deterministically against GTUBE, spam headers, and spam heuristics. */
export function evaluateSpam(
  input: { from: string; subject: string; text?: string; html?: string; headers?: Record<string, string> },
  policy: { spamFilterEnabled: boolean; spamThreshold: number; spamAction: MailSpamAction },
): SpamEvaluation {
  if (!policy.spamFilterEnabled) return { spam: false, score: 0, reasons: [] };
  let score = 0;
  const reasons: string[] = [];
  const combined = `${input.subject}\n${input.text ?? ""}\n${input.html ?? ""}`;
  if (combined.includes(GTUBE_SPAM_SIGNATURE)) {
    score += 100;
    reasons.push("GTUBE spam test signature");
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k.toLowerCase()] = v;
  if (headers["x-spam-flag"]?.trim().toLowerCase() === "yes") {
    score += 10;
    reasons.push("X-Spam-Flag: YES");
  }
  if (headers["x-spam-score"]) {
    const parsed = Number.parseFloat(headers["x-spam-score"]);
    if (Number.isFinite(parsed) && parsed > 0) {
      score += parsed;
      reasons.push(`X-Spam-Score: ${parsed}`);
    }
  }
  const lowerCombined = combined.toLowerCase();
  for (const phrase of SPAM_PHRASES) {
    if (lowerCombined.includes(phrase)) {
      score += 3;
      reasons.push(`Spam phrase matched`);
    }
  }
  const spam = score >= policy.spamThreshold;
  return { spam, score, reasons, ...(spam ? { action: policy.spamAction } : {}) };
}

export interface RuleEvalMessage {
  from: string;
  to: string[];
  subject: string;
  headers?: Record<string, string>;
  attachments?: { name: string }[];
}

export interface OrgRuleMatchResult {
  matched: MailOrgRuleRecord[];
  terminal?: MailOrgRuleRecord;
  tags: string[];
  routeTo?: string;
}

function ruleMatches(rule: MailOrgRuleRecord, message: RuleEvalMessage): boolean {
  const c = rule.conditions;
  const from = message.from.trim().toLowerCase();
  const fromDomain = from.includes("@") ? from.slice(from.lastIndexOf("@") + 1) : "";
  const recipients = message.to.map((addr) => addr.trim().toLowerCase());
  const subject = message.subject.toLowerCase();
  const attachments = message.attachments ?? [];

  if (c.sender && from !== c.sender.trim().toLowerCase()) return false;
  if (c.senderDomain) {
    const want = c.senderDomain.trim().toLowerCase().replace(/^@/, "");
    if (fromDomain !== want && !fromDomain.endsWith(`.${want}`)) return false;
  }
  if (c.recipient) {
    const want = c.recipient.trim().toLowerCase();
    if (!recipients.some((r) => r === want || r.endsWith(`@${want.replace(/^@/, "")}`))) return false;
  }
  if (c.subjectContains && !subject.includes(c.subjectContains.trim().toLowerCase())) return false;
  if (c.headerName || c.headerContains) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(message.headers ?? {})) headers[k.toLowerCase()] = v;
    if (c.headerName) {
      const value = headers[c.headerName.trim().toLowerCase()];
      if (value === undefined) return false;
      if (c.headerContains && !value.toLowerCase().includes(c.headerContains.trim().toLowerCase())) return false;
    } else if (c.headerContains) {
      const needle = c.headerContains.trim().toLowerCase();
      if (!Object.values(headers).some((v) => v.toLowerCase().includes(needle))) return false;
    }
  }
  if (c.hasAttachment !== undefined && (attachments.length > 0) !== c.hasAttachment) return false;
  if (c.attachmentNameContains) {
    const needle = c.attachmentNameContains.trim().toLowerCase();
    if (!attachments.some((file) => file.name.toLowerCase().includes(needle))) return false;
  }
  return true;
}

/** Evaluates enabled organization filtering rules in priority order for a given direction. */
export function evaluateOrgRules(
  rules: MailOrgRuleRecord[],
  direction: "inbound" | "outbound",
  message: RuleEvalMessage,
): OrgRuleMatchResult {
  const matched: MailOrgRuleRecord[] = [];
  const tags: string[] = [];
  let terminal: MailOrgRuleRecord | undefined;
  let routeTo: string | undefined;

  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.direction !== direction && rule.direction !== "both") continue;
    if (!ruleMatches(rule, message)) continue;
    matched.push(rule);
    if (rule.action.type === "tag" && rule.action.tag) {
      tags.push(rule.action.tag.trim());
    } else if (rule.action.type === "route" && rule.action.routeTo && !routeTo) {
      routeTo = rule.action.routeTo.trim().toLowerCase();
    } else if ((rule.action.type === "reject" || rule.action.type === "quarantine") && !terminal) {
      terminal = rule;
      break;
    }
  }
  return { matched, ...(terminal ? { terminal } : {}), tags, ...(routeTo ? { routeTo } : {}) };
}

/** Matches a sender email address against a user's personal blocked senders list (exact address or @domain). */
export function matchesBlockedSender(from: string, blocked: MailBlockedSenderRecord[]): MailBlockedSenderRecord | undefined {
  const lower = from.trim().toLowerCase();
  if (!lower) return undefined;
  return blocked.find((entry) => {
    const pattern = entry.sender.trim().toLowerCase();
    if (!pattern) return false;
    if (pattern.startsWith("@")) return lower.endsWith(pattern);
    return lower === pattern;
  });
}
