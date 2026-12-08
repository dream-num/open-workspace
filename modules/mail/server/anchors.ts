import { createHash } from "node:crypto";
import {
  resolvePinnedAnchor,
  type AnchorResolutionResult,
  type PinnedAnchor,
} from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { normalizeAnchorQuote, type PassageAnchorQuote } from "@open-workspace/core/knowledge";
import {
  canonicalMailPartText,
  MAIL_HTML_MIME_PART,
  MAIL_PLAIN_MIME_PART,
  splitMailParagraphs,
  type MailMessage,
  type MailPartAnchor,
} from "@open-workspace/mail-contracts";

/*
 * Server-side mailPart revision hashing and live-ACL anchor resolution (BP87; Z.17 E.8, E.9).
 * Always verifies caller mailbox read access and strict mailbox ownership before touching or disclosing message content.
 */

export interface MailAnchorReader {
  use(context: ExecutionContext, address: string, need?: "read" | "sendAs" | "modify"): Promise<unknown>;
  thread(context: ExecutionContext, input: { mailbox: string; message: string }): Promise<{ mailbox: string; messages: MailMessage[] }>;
}

const ACCESS_DENIED_CODES = new Set([
  "forbidden",
  "unauthenticated",
  "not_enabled",
  "not_configured",
  "precondition_failed",
]);

/** Deterministic content revision hash for a mail message, shared by `mailKnowledge` and `resolveMailPartAnchor`. */
export function mailMessageRevision(
  row: Pick<MailMessage, "subject" | "text" | "html" | "from" | "to" | "cc" | "bcc" | "folders" | "receivedAt">,
): string {
  const bcc = row.folders.includes("sent") ? row.bcc : [];
  return createHash("sha256")
    .update(JSON.stringify([row.subject, row.text, row.html ?? "", row.from, row.to, row.cc, bcc, row.receivedAt]))
    .digest("hex");
}

function alternateMimePart(mimePart: string): string {
  return mimePart.trim().toLowerCase() === MAIL_HTML_MIME_PART ? MAIL_PLAIN_MIME_PART : MAIL_HTML_MIME_PART;
}

function locateBestQuoteOffset(text: string, quote: PassageAnchorQuote): number | undefined {
  const candidates: number[] = [];
  let cursor = 0;
  while (cursor <= text.length) {
    const idx = text.indexOf(quote.exact, cursor);
    if (idx === -1) break;
    candidates.push(idx);
    cursor = idx + 1;
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];

  let bestIndex = candidates[0];
  let bestScore = -1;
  for (const idx of candidates) {
    let score = 0;
    if (quote.prefix) {
      const before = text.slice(Math.max(0, idx - quote.prefix.length), idx);
      if (before === quote.prefix) score += 2;
      else if (before.endsWith(quote.prefix.slice(-Math.min(8, quote.prefix.length)))) score += 1;
    }
    if (quote.suffix) {
      const afterStart = idx + quote.exact.length;
      const after = text.slice(afterStart, afterStart + quote.suffix.length);
      if (after === quote.suffix) score += 2;
      else if (after.startsWith(quote.suffix.slice(0, Math.min(8, quote.suffix.length)))) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIndex = idx;
    }
  }
  return bestIndex;
}

function resourceMatchesAnchor(pinned: PinnedAnchor, anchorMailbox: string, messageId: string): boolean {
  if (pinned.resource.type !== "mail.message") return true;
  let parsed: unknown;
  try {
    parsed = JSON.parse(pinned.resource.id);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2 || !parsed.every((value) => typeof value === "string")) {
    return false;
  }
  const [resMailbox, resMessage] = parsed as [string, string];
  return resMailbox.trim().toLowerCase() === anchorMailbox && resMessage === messageId;
}

function resolvedMailboxAddressOf(used: unknown): string | undefined {
  if (!used || typeof used !== "object") return undefined;
  const record = used as { mailbox?: { address?: unknown } };
  return typeof record.mailbox?.address === "string" ? record.mailbox.address.trim().toLowerCase() : undefined;
}

function messageMailboxOwnerOf(row: MailMessage): string | undefined {
  const extended = row as MailMessage & { accountId?: unknown; mailbox?: unknown };
  if (typeof extended.accountId === "string") return extended.accountId.trim().toLowerCase();
  if (typeof extended.mailbox === "string") return extended.mailbox.trim().toLowerCase();
  return undefined;
}

/**
 * Resolves a pinned `mailPart` anchor under the caller's live mailbox read permissions via `resolvePinnedAnchor`.
 * Enforces mailbox read ACLs and strict `mailboxId` ownership verification first so unauthorized or mismatched
 * callers receive `unavailable/unreadable` without leaking message existence, deletion, or body excerpts.
 */
export async function resolveMailPartAnchor(
  context: ExecutionContext,
  reader: MailAnchorReader,
  pinned: PinnedAnchor,
): Promise<AnchorResolutionResult> {
  if (pinned.anchor.kind !== "mailPart") {
    throw new WorkspaceError("invalid_input", "mail.anchor.resolve requires a mailPart passage anchor.");
  }
  const anchor: MailPartAnchor = pinned.anchor;
  const anchorMailbox = anchor.mailboxId.trim().toLowerCase();
  const quote = normalizeAnchorQuote(anchor.quote);

  return resolvePinnedAnchor(pinned, {
    async canRead() {
      if (!anchorMailbox) return false;
      if (pinned.resource.workspace !== context.workspace) return false;
      if (!resourceMatchesAnchor(pinned, anchorMailbox, anchor.messageId)) return false;
      try {
        const used = await reader.use(context, anchor.mailboxId, "read");
        const resolvedAddress = resolvedMailboxAddressOf(used);
        if (resolvedAddress !== undefined && resolvedAddress !== anchorMailbox) return false;
        return true;
      } catch (error) {
        if (isWorkspaceError(error) && ACCESS_DENIED_CODES.has(error.code)) return false;
        throw error;
      }
    },
    async inspect() {
      let thread: { mailbox: string; messages: MailMessage[] } | undefined;
      try {
        thread = await reader.thread(context, { mailbox: anchor.mailboxId, message: anchor.messageId });
      } catch (error) {
        if (isWorkspaceError(error) && ACCESS_DENIED_CODES.has(error.code)) {
          return { exists: false, readable: false };
        }
        if (isWorkspaceError(error) && error.code === "not_found") {
          return { exists: false, readable: true };
        }
        throw error;
      }
      const threadMailbox = typeof thread?.mailbox === "string" ? thread.mailbox.trim().toLowerCase() : "";
      if (!threadMailbox || threadMailbox !== anchorMailbox) {
        return { exists: false, readable: false };
      }

      const row = thread.messages.find((item) => item.id === anchor.messageId);
      if (!row || row.folders.some((folder) => ["trash", "spam", "junk"].includes(folder))) {
        return { exists: false, readable: true };
      }
      const rowOwner = messageMailboxOwnerOf(row);
      if (rowOwner !== undefined && (!rowOwner || rowOwner !== anchorMailbox)) {
        return { exists: false, readable: false };
      }

      const currentRevision = mailMessageRevision(row);
      const pinnedRevisionRetained = pinned.revision && pinned.revision !== currentRevision ? false : undefined;
      const primary = canonicalMailPartText(row, anchor.mimePart);

      if (primary) {
        const partText = primary.text;
        const inBounds = anchor.startOffset >= 0 && anchor.startOffset < partText.length;
        let textAtPinned: string | undefined;
        if (quote) {
          textAtPinned = inBounds ? partText.slice(anchor.startOffset, anchor.startOffset + quote.exact.length) : "";
        } else if (inBounds) {
          const paragraphs = splitMailParagraphs(partText, primary.mimePart);
          const enclosing = paragraphs.find((entry) => anchor.startOffset >= entry.startOffset && anchor.startOffset < entry.endOffset);
          textAtPinned = enclosing?.text ?? partText.slice(anchor.startOffset, Math.min(partText.length, anchor.startOffset + 200));
        }

        let movedAnchor: MailPartAnchor | undefined;
        if (quote && textAtPinned !== quote.exact) {
          const primaryMovedIdx = locateBestQuoteOffset(partText, quote);
          if (primaryMovedIdx !== undefined) {
            movedAnchor = { ...anchor, mimePart: primary.mimePart, startOffset: primaryMovedIdx, quote };
          } else {
            const fallback = canonicalMailPartText(row, alternateMimePart(primary.mimePart));
            if (fallback) {
              const fallbackIdx = locateBestQuoteOffset(fallback.text, quote);
              if (fallbackIdx !== undefined) {
                movedAnchor = { ...anchor, mimePart: fallback.mimePart, startOffset: fallbackIdx, quote };
              }
            }
          }
        }

        return {
          exists: true,
          readable: true,
          currentRevision,
          ...(textAtPinned !== undefined ? { textAtPinned } : {}),
          currentText: partText,
          structuralMatch: inBounds,
          ...(movedAnchor ? { movedAnchor } : {}),
          ...(pinnedRevisionRetained !== undefined ? { pinnedRevisionRetained } : {}),
        };
      }

      const fallback = canonicalMailPartText(row, alternateMimePart(anchor.mimePart));
      if (fallback && quote) {
        const fallbackIdx = locateBestQuoteOffset(fallback.text, quote);
        if (fallbackIdx !== undefined) {
          return {
            exists: true,
            readable: true,
            currentRevision,
            structuralMatch: false,
            movedAnchor: { ...anchor, mimePart: fallback.mimePart, startOffset: fallbackIdx, quote },
            ...(pinnedRevisionRetained !== undefined ? { pinnedRevisionRetained } : {}),
          };
        }
      }
      return {
        exists: true,
        readable: true,
        currentRevision,
        structuralMatch: false,
        ...(pinnedRevisionRetained !== undefined ? { pinnedRevisionRetained } : {}),
      };
    },
  });
}
