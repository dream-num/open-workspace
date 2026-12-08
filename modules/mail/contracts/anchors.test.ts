import assert from "node:assert/strict";
import { test } from "node:test";
import { isPassageAnchor, QUOTE_CONTEXT_MAX_CHARS } from "@open-workspace/core/knowledge";
import {
  buildMailPartAnchor,
  canonicalMailPartText,
  extractMailMessageParagraphs,
  extractSafeHtmlText,
  MAIL_HTML_MIME_PART,
  MAIL_PLAIN_MIME_PART,
  mailPartAnchorHref,
  MAX_MAIL_PART_CHARS,
  MAX_PARAGRAPHS_PER_PART,
  MAX_URL_QUOTE_EXACT_CHARS,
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

test("extractSafeHtmlText and splitMailParagraphs stay linear and bounded on pathological inputs", () => {
  // Pathological unclosed <style>, unclosed <!--, and 500k '<' must finish in milliseconds.
  const start = performance.now();
  const unclosedStyle = "<p>Before style.</p>" + "<style>".repeat(50_000);
  const styleOut = extractSafeHtmlText(unclosedStyle);
  assert.equal(styleOut, "Before style.");

  const unclosedComment = "<p>Before comment.</p>" + "<!--".repeat(50_000);
  assert.equal(extractSafeHtmlText(unclosedComment), "Before comment.");

  const manyLt = "<".repeat(500_000);
  const ltOut = extractSafeHtmlText(manyLt);
  assert.ok(ltOut.length <= MAX_MAIL_PART_CHARS);

  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 1000, `Pathological HTML extraction took ${elapsedMs.toFixed(1)} ms`);

  // Huge paragraph counts are strictly capped at MAX_PARAGRAPHS_PER_PART (200).
  const hugePlain = Array.from({ length: 1000 }, (_, i) => `Paragraph number ${i + 1} content.`).join("\n\n");
  const plainParagraphs = splitMailParagraphs(hugePlain, MAIL_PLAIN_MIME_PART);
  assert.equal(plainParagraphs.length, MAX_PARAGRAPHS_PER_PART);

  const hugeHtml = Array.from({ length: 1000 }, (_, i) => `<p>HTML para ${i + 1}.</p>`).join("");
  const htmlResult = extractMailMessageParagraphs({ html: hugeHtml });
  assert.equal(htmlResult.paragraphs.length, MAX_PARAGRAPHS_PER_PART);
});

test("mailPartAnchorHref caps URL quote length to 240 code points while preserving prefix/suffix", () => {
  const longExact = "Segment ".repeat(80).trim(); // 639 chars (> 240)
  const anchor = {
    kind: "mailPart" as const,
    mailboxId: "alice@openworkspace.test",
    messageId: "m-long",
    mimePart: MAIL_PLAIN_MIME_PART,
    startOffset: 10,
    quote: {
      exact: longExact,
      prefix: "Leading context before quote.\n\n",
      suffix: "\n\nTrailing context after quote.",
    },
  };
  const href = mailPartAnchorHref(anchor, "rev-long");
  const params = new URLSearchParams(href.split("?")[1]);
  const urlQuote = params.get("quote") ?? "";
  const urlPrefix = params.get("prefix") ?? "";
  const urlSuffix = params.get("suffix") ?? "";
  assert.equal([...urlQuote].length, MAX_URL_QUOTE_EXACT_CHARS);
  assert.equal(longExact.startsWith(urlQuote), true);
  assert.ok([...urlPrefix].length <= QUOTE_CONTEXT_MAX_CHARS);
  assert.ok([...urlSuffix].length <= QUOTE_CONTEXT_MAX_CHARS);
  assert.equal(longExact.slice(urlQuote.length, urlQuote.length + urlSuffix.length), urlSuffix);
});

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test("4,000-paragraph >230 KB emails parse in linear O(B) time with bounded quotes and surrogate-pair safety", () => {
  const unit = "Commercial approval notes for Q4 renewal review and compliance.\n\n";
  const massiveBody = unit.repeat(4_000); // > 250 KB, 4,000 paragraphs
  assert.ok(massiveBody.length > 230_000);

  const t0 = performance.now();
  const paragraphs = splitMailParagraphs(massiveBody, MAIL_PLAIN_MIME_PART);
  const extracted = extractMailMessageParagraphs({ text: massiveBody });
  const elapsedMs = performance.now() - t0;

  assert.equal(paragraphs.length, MAX_PARAGRAPHS_PER_PART);
  assert.equal(extracted.paragraphs.length, MAX_PARAGRAPHS_PER_PART);
  assert.ok((extracted.parts.get(MAIL_PLAIN_MIME_PART)?.length ?? 0) <= MAX_MAIL_PART_CHARS);
  assert.ok(elapsedMs < 500, `4,000-paragraph email took ${elapsedMs.toFixed(1)} ms (expected < 500 ms)`);

  // Surrogate-pair boundary safety around the 66-UTF-16-unit context window: no orphaned surrogates in prefix/suffix.
  const emojiHeavy = `${"🚀".repeat(50)}\n\nMiddle target clause.\n\n${"🔥".repeat(50)}`;
  const emojiParagraphs = splitMailParagraphs(emojiHeavy, MAIL_PLAIN_MIME_PART);
  assert.equal(emojiParagraphs.length, 3);
  assert.ok(emojiParagraphs[1].quote.prefix);
  assert.ok(emojiParagraphs[1].quote.suffix);
  assert.equal(hasLoneSurrogate(emojiParagraphs[1].quote.prefix!), false);
  assert.equal(hasLoneSurrogate(emojiParagraphs[1].quote.suffix!), false);
  assert.ok([...emojiParagraphs[1].quote.prefix!].length <= QUOTE_CONTEXT_MAX_CHARS);
  assert.ok([...emojiParagraphs[1].quote.suffix!].length <= QUOTE_CONTEXT_MAX_CHARS);
});
