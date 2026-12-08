import { createHash } from "node:crypto";
import {
  resolvePinnedAnchor,
  type AnchorResolutionResult,
  type PinnedAnchor,
} from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { normalizeAnchorQuote } from "@open-workspace/core/knowledge";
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
 * Always checks caller mailbox read access before touching message existence or body text.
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

/**
 * Resolves a pinned `mailPart` anchor under the caller's live mailbox read permissions via `resolvePinnedAnchor`.
 * Enforces mailbox read ACLs first (`canRead`) so unauthorized callers receive `unavailable/unreadable` without
 * leaking message existence, deletion, or body excerpts.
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
  const quote = normalizeAnchorQuote(anchor.quote);

  return resolvePinnedAnchor(pinned, {
    async canRead() {
      if (pinned.resource.workspace !== context.workspace) return false;
      try {
        await reader.use(context, anchor.mailboxId, "read");
        return true;
      } catch (error) {
        if (isWorkspaceError(error) && ACCESS_DENIED_CODES.has(error.code)) return false;
        throw error;
      }
    },
    async inspect() {
      let thread: { messages: MailMessage[] } | undefined;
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
      const row = thread?.messages.find((item) => item.id === anchor.messageId);
      if (!row || row.folders.some((folder) => ["trash", "spam", "junk"].includes(folder))) {
        return { exists: false, readable: true };
      }
      const currentRevision = mailMessageRevision(row);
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
        if (quote && textAtPinned !== quote.exact && !partText.includes(quote.exact)) {
          const fallback = canonicalMailPartText(row, alternateMimePart(primary.mimePart));
          if (fallback) {
            const altIdx = fallback.text.indexOf(quote.exact);
            if (altIdx >= 0) {
              movedAnchor = { ...anchor, mimePart: fallback.mimePart, startOffset: altIdx, quote };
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
          ...(pinned.revision && pinned.revision !== currentRevision ? { pinnedRevisionRetained: false } : {}),
        };
      }

      const fallback = canonicalMailPartText(row, alternateMimePart(anchor.mimePart));
      if (fallback && quote) {
        const altIdx = fallback.text.indexOf(quote.exact);
        if (altIdx >= 0) {
          return {
            exists: true,
            readable: true,
            currentRevision,
            structuralMatch: false,
            movedAnchor: { ...anchor, mimePart: fallback.mimePart, startOffset: altIdx, quote },
          };
        }
      }
      return {
        exists: true,
        readable: true,
        currentRevision,
        structuralMatch: false,
        ...(pinned.revision && pinned.revision !== currentRevision ? { pinnedRevisionRetained: false } : {}),
      };
    },
  });
}
