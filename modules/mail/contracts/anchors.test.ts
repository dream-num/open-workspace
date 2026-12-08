import assert from "node:assert/strict";
import { test } from "node:test";
import { isPassageAnchor, QUOTE_CONTEXT_MAX_CHARS } from "@open-workspace/core/knowledge";
import {
  buildMailPartAnchor,
  canonicalMailPartText,
  extractMailMessageParagraphs,
  MAIL_HTML_MIME_PART,
  MAIL_PLAIN_MIME_PART,
  mailPartAnchorHref,
  parseMailPartAnchorQuery,
  splitMailParagraphs,
} from "./anchors.ts";

test("splitMailParagraphs produces exact UTF-16 offsets and bounded 32-code-point quotes", () => {
  const longPrefix = "Opening context with emoji 🚀🔥✨ and extra words exceeding thirty-two code points.";
  const second = "We approve the 85% discount for this order only, with a full year paid in advance.";
  const longSuffix = "Closing remarks with Chinese 简体中文文本 and additional trailing characters past thirty-two.";
  const body = `${longPrefix}\r\n\r\n${second}\r\n\r\n${longSuffix}`;

  const paragraphs = splitMailParagraphs(body, MAIL_PLAIN_MIME_PART);
  assert.equal(paragraphs.length, 3);

  const normalized = body.replace(/\r\n/g, "\n");
  assert.equal(paragraphs[0].startOffset, 0);
  assert.equal(paragraphs[0].text, longPrefix);
  assert.equal(paragraphs[0].quote.prefix, undefined);
  assert.ok(paragraphs[0].quote.suffix);
  assert.ok([...paragraphs[0].quote.suffix].length <= QUOTE_CONTEXT_MAX_CHARS);

  assert.equal(paragraphs[1].text, second);
  assert.equal(normalized.slice(paragraphs[1].startOffset, paragraphs[1].endOffset), second);
  assert.equal(paragraphs[1].quote.exact, second);
  assert.ok(paragraphs[1].quote.prefix);
  assert.ok(paragraphs[1].quote.suffix);
  assert.equal([...paragraphs[1].quote.prefix].length, QUOTE_CONTEXT_MAX_CHARS);
  assert.equal([...paragraphs[1].quote.suffix].length, QUOTE_CONTEXT_MAX_CHARS);

  assert.equal(paragraphs[2].text, longSuffix);
  assert.equal(normalized.slice(paragraphs[2].startOffset, paragraphs[2].endOffset), longSuffix);
  assert.equal(paragraphs[2].quote.suffix, undefined);

  const anchor = buildMailPartAnchor({
    mailboxId: "alice@openworkspace.test",
    messageId: "m-42",
    mimePart: MAIL_PLAIN_MIME_PART,
    partText: normalized,
    startOffset: paragraphs[1].startOffset,
    text: paragraphs[1].text,
  });
  assert.equal(isPassageAnchor(anchor), true);
  assert.equal(anchor.kind, "mailPart");
  assert.equal(anchor.startOffset, paragraphs[1].startOffset);
  assert.deepEqual(anchor.quote, paragraphs[1].quote);
});

test("extractMailMessageParagraphs extracts HTML MIME part paragraphs and deduplicates matching plain text", () => {
  const html = "<p>First HTML paragraph.</p><p>Second HTML paragraph with <strong>bold</strong> terms.</p><p>Third HTML paragraph.</p>";
  const matchingPlain = "First HTML paragraph.\n\nSecond HTML paragraph with bold terms.\n\nThird HTML paragraph.";
  const same = extractMailMessageParagraphs({ text: matchingPlain, html });
  assert.equal(same.paragraphs.length, 3);
  assert.ok(same.paragraphs.every((entry) => entry.mimePart === MAIL_HTML_MIME_PART));
  assert.equal(same.paragraphs[1].text, "Second HTML paragraph with bold terms.");
  const htmlBody = same.parts.get(MAIL_HTML_MIME_PART)!;
  assert.equal(htmlBody.slice(same.paragraphs[1].startOffset, same.paragraphs[1].endOffset), same.paragraphs[1].text);

  // Distinct plain-text paragraphs are retained under text/plain without duplicating HTML paragraphs.
  const mixed = extractMailMessageParagraphs({
    text: "First HTML paragraph.\n\nPlain-only footnote for terminal readers.",
    html,
  });
  assert.equal(mixed.paragraphs.filter((entry) => entry.mimePart === MAIL_HTML_MIME_PART).length, 3);
  const plainOnly = mixed.paragraphs.filter((entry) => entry.mimePart === MAIL_PLAIN_MIME_PART);
  assert.equal(plainOnly.length, 1);
  assert.equal(plainOnly[0].text, "Plain-only footnote for terminal readers.");

  assert.equal(canonicalMailPartText({ text: "hello" }, "1")?.mimePart, MAIL_PLAIN_MIME_PART);
  assert.equal(canonicalMailPartText({ html: "<p>hello</p>" }, "text/html")?.mimePart, MAIL_HTML_MIME_PART);
});

test("mailPartAnchorHref and parseMailPartAnchorQuery round-trip anchor parameters cleanly", () => {
  const anchor = {
    kind: "mailPart" as const,
    mailboxId: "alice@openworkspace.test",
    messageId: "msg/100+a",
    mimePart: MAIL_HTML_MIME_PART,
    startOffset: 42,
    quote: {
      exact: "Approved for Q4 renewal.",
      prefix: "Summary:\n",
      suffix: "\nSigned off by Finance.",
    },
  };
  const href = mailPartAnchorHref(anchor, "rev-abc");
  assert.match(href, /^#\/mail\/message\/msg%2F100%2Ba\?/);
  const [, query] = href.split("?");
  const parsed = parseMailPartAnchorQuery(query, { messageId: anchor.messageId });
  assert.deepEqual(parsed.anchor, anchor);
  assert.equal(parsed.revision, "rev-abc");
});
