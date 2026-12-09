import type { DecisionEvidenceMenuTarget } from "@open-workspace/client-core/decision-evidence-menu";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { normalizeAnchorQuote } from "@open-workspace/core/knowledge";
import {
  buildMailPartAnchor,
  extractMailMessageParagraphs,
  MAIL_HTML_MIME_PART,
  MAIL_MESSAGE_RESOURCE,
  MAIL_PLAIN_MIME_PART,
  type MailBodyParagraph,
  type MailMessage,
} from "@open-workspace/mail-contracts";

/*
 * Canonical "Use as evidence" target builder for Mail paragraphs & messages (BP91; Z.17 E.16, DEC-BP-116).
 * Matches `evidence-service.ts` live ACL verification (`resource.id = JSON.stringify([mailboxId, messageId])`).
 */

export function buildMailParagraphEvidenceTarget(input: {
  workspace: string;
  mailboxId: string;
  message: Pick<MailMessage, "id" | "subject" | "from" | "receivedAt" | "text" | "html">;
  paragraph?: MailBodyParagraph;
  selectedText?: string;
}): DecisionEvidenceMenuTarget {
  const { parts, paragraphs } = extractMailMessageParagraphs(input.message);
  const selected = input.selectedText?.trim();

  let mailAnchor: ReturnType<typeof buildMailPartAnchor> | undefined;

  if (input.paragraph) {
    const partText = parts.get(input.paragraph.mimePart) ?? input.paragraph.text;
    mailAnchor = buildMailPartAnchor({
      mailboxId: input.mailboxId,
      messageId: input.message.id,
      mimePart: input.paragraph.mimePart,
      partText,
      startOffset: input.paragraph.startOffset,
      text: input.paragraph.text,
    });
  } else if (selected) {
    const preferredOrder = [MAIL_HTML_MIME_PART, MAIL_PLAIN_MIME_PART];
    for (const mimePart of preferredOrder) {
      const partText = parts.get(mimePart);
      if (!partText) continue;
      const offset = partText.indexOf(selected);
      if (offset >= 0) {
        mailAnchor = buildMailPartAnchor({
          mailboxId: input.mailboxId,
          messageId: input.message.id,
          mimePart,
          partText,
          startOffset: offset,
          text: selected,
        });
        break;
      }
    }
    if (!mailAnchor) {
      const fallbackPart = paragraphs[0]?.mimePart ?? (input.message.html ? MAIL_HTML_MIME_PART : MAIL_PLAIN_MIME_PART);
      const quote = normalizeAnchorQuote({ exact: selected });
      mailAnchor = {
        kind: "mailPart",
        mailboxId: input.mailboxId,
        messageId: input.message.id,
        mimePart: fallbackPart,
        startOffset: 0,
        ...(quote ? { quote } : {}),
      };
    }
  } else if (paragraphs[0]) {
    const first = paragraphs[0];
    const partText = parts.get(first.mimePart) ?? first.text;
    mailAnchor = buildMailPartAnchor({
      mailboxId: input.mailboxId,
      messageId: input.message.id,
      mimePart: first.mimePart,
      partText,
      startOffset: first.startOffset,
      text: first.text,
    });
  } else {
    const fallbackText = (input.message.subject || input.message.from || "").trim();
    const quote = fallbackText ? normalizeAnchorQuote({ exact: fallbackText }) : undefined;
    mailAnchor = {
      kind: "mailPart",
      mailboxId: input.mailboxId,
      messageId: input.message.id,
      mimePart: input.message.html ? MAIL_HTML_MIME_PART : MAIL_PLAIN_MIME_PART,
      startOffset: 0,
      ...(quote ? { quote } : {}),
    };
  }

  // Mail messages are immutable content-addressed snapshots; omit `revision` rather than sending
  // a client timestamp so `resolveMailPartAnchor` never falsely reports `version_not_retained`.
  const anchor: PinnedAnchor = {
    resource: {
      workspace: input.workspace,
      type: MAIL_MESSAGE_RESOURCE,
      id: JSON.stringify([input.mailboxId, input.message.id]),
    },
    anchor: mailAnchor,
  };

  const title = input.message.subject?.trim() || input.message.from;
  return {
    anchor,
    ...(mailAnchor.quote ? { quote: mailAnchor.quote, excerpt: mailAnchor.quote.exact } : {}),
    ...(title ? { title } : {}),
    sourceApp: "mail",
  };
}
