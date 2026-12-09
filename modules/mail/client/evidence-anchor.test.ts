import assert from "node:assert/strict";
import { test } from "node:test";
import { isPinnedAnchor, passageAnchorHref } from "@open-workspace/core/anchors";
import {
  extractMailMessageParagraphs,
  MAIL_HTML_MIME_PART,
  MAIL_MESSAGE_RESOURCE,
  MAIL_PLAIN_MIME_PART,
} from "@open-workspace/mail-contracts";
import { buildMailParagraphEvidenceTarget } from "./evidence-anchor.ts";

test("buildMailParagraphEvidenceTarget builds canonical mailPart PinnedAnchor for plain-text paragraph #2", () => {
  const para1 = "Hi team, thanks for sending over the Q1 renewal proposal.";
  const para2 = "Finance approves the 85% renewal discount for this order only, paid annually in advance.";
  const para3 = "Please confirm signature by Friday.";
  const message = {
    id: "mail-msg-42",
    subject: "Acme Renewal Approval",
    from: "finance@openworkspace.test",
    receivedAt: 1733700004000,
    text: `${para1}\n\n${para2}\n\n${para3}`,
  };

  const { paragraphs } = extractMailMessageParagraphs(message);
  assert.equal(paragraphs.length, 3);

  const target = buildMailParagraphEvidenceTarget({
    workspace: "default",
    mailboxId: "alice@openworkspace.test",
    message,
    paragraph: paragraphs[1],
  });

  assert.equal(isPinnedAnchor(target.anchor), true);
  assert.equal(target.anchor.revision, undefined);
  assert.equal(target.anchor.resource.type, MAIL_MESSAGE_RESOURCE);
  assert.deepEqual(JSON.parse(target.anchor.resource.id), ["alice@openworkspace.test", "mail-msg-42"]);
  assert.equal(target.anchor.anchor.kind, "mailPart");
  if (target.anchor.anchor.kind !== "mailPart") throw new Error("Expected mailPart anchor");
  assert.equal(target.anchor.anchor.mailboxId, "alice@openworkspace.test");
  assert.equal(target.anchor.anchor.messageId, "mail-msg-42");
  assert.equal(target.anchor.anchor.mimePart, MAIL_PLAIN_MIME_PART);
  assert.equal(target.anchor.anchor.startOffset, paragraphs[1].startOffset);
  assert.equal(target.anchor.anchor.quote?.exact, para2);
  assert.ok(target.anchor.anchor.quote?.prefix);
  assert.ok(target.anchor.anchor.quote?.suffix);
  assert.equal(target.sourceApp, "mail");
  assert.match(passageAnchorHref(target.anchor.resource, target.anchor.anchor) ?? "", /^#\/mail\/message\/mail-msg-42\?/);
});

test("buildMailParagraphEvidenceTarget builds canonical HTML mailPart PinnedAnchor for selected text", () => {
  const message = {
    id: "mail-html-9",
    subject: "Legal Sign-Off",
    from: "legal@openworkspace.test",
    receivedAt: 1733700005000,
    text: "Intro note.\n\nApproved addendum #7 with cap.\n\nRegards.",
    html: "<p>Intro note.</p><p>Approved <strong>addendum #7</strong> with cap.</p><p>Regards.</p>",
  };

  const target = buildMailParagraphEvidenceTarget({
    workspace: "default",
    mailboxId: "alice@openworkspace.test",
    message,
    selectedText: "Approved addendum #7 with cap.",
  });

  assert.equal(isPinnedAnchor(target.anchor), true);
  assert.equal(target.anchor.revision, undefined);
  assert.equal(target.anchor.anchor.kind, "mailPart");
  if (target.anchor.anchor.kind !== "mailPart") throw new Error("Expected mailPart anchor");
  assert.equal(target.anchor.anchor.mimePart, MAIL_HTML_MIME_PART);
  assert.equal(target.anchor.anchor.quote?.exact, "Approved addendum #7 with cap.");
  assert.ok(target.anchor.anchor.startOffset > 0);
});
