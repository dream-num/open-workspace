import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appendCardLinksHtml,
  hasRichFormatting,
  htmlToPlainText,
  plainTextToHtml,
  safeHref,
  sanitizeComposerHtml,
  stripTrailingCardLinksHtml,
} from "./rich-text.ts";

test("plainTextToHtml and htmlToPlainText round-trip ordinary lines, blank lines and signatures", () => {
  const cases = [
    "",
    "Hello world",
    "Line one\nLine two",
    "Paragraph one\n\nParagraph two",
    "\n\n--\nAlice",
    "Special <chars> & \"quotes\"",
    "Hello trailing ",
    "  Indented  line  ",
  ];
  for (const input of cases) {
    const html = plainTextToHtml(input);
    assert.equal(htmlToPlainText(html), input);
    assert.equal(hasRichFormatting(html), false);
  }
  assert.equal(plainTextToHtml("Hello "), "<div>Hello&nbsp;</div>");
});

test("htmlToPlainText extracts readable text from formatted lists, headings and inline styles", () => {
  assert.equal(
    htmlToPlainText("<div><b>Hello</b> <i>team</i>,</div><div><br></div><ul><li>First item</li><li>Second item</li></ul>"),
    "Hello team,\n\n- First item\n- Second item",
  );
  assert.equal(
    htmlToPlainText("<ol><li>Step one</li><li>Step two</li></ol>"),
    "1. Step one\n2. Step two",
  );
  assert.equal(
    htmlToPlainText("<p>Visit <a href=\"https://example.com\">Example</a>&nbsp;now</p>"),
    "Visit Example now",
  );
});

test("sanitizeComposerHtml keeps formatting and strips scripts, event handlers and unsafe URLs", () => {
  const dirty = '<div onclick="alert(1)"><b style="color: #0b57d0; background-image: url(https://evil.test/x)">Bold</b><script>alert(2)</script><a href="javascript:alert(3)">Bad</a><a href="https://example.com/path">Good</a><img src="https://tracker.test/p.png"><img src="data:image/png;base64,iVBORw0KGgo=" alt="pic"></div>';
  const clean = sanitizeComposerHtml(dirty);
  assert.doesNotMatch(clean, /onclick|script|javascript:|evil\.test|tracker\.test/i);
  assert.match(clean, /<b[^>]*>Bold<\/b>/);
  assert.match(clean, /<a href="https:\/\/example\.com\/path" target="_blank" rel="noopener noreferrer">Good<\/a>/);
  assert.match(clean, /<img src="data:image\/png;base64,iVBORw0KGgo=" alt="pic">/);
  assert.equal(hasRichFormatting(clean), true);
});

test("safeHref normalizes web URLs and rejects unsafe schemes", () => {
  assert.equal(safeHref("https://example.com/a"), "https://example.com/a");
  assert.equal(safeHref("example.com/docs"), "https://example.com/docs");
  assert.equal(safeHref("mailto:alice@openworkspace.test"), "mailto:alice@openworkspace.test");
  assert.equal(safeHref("javascript:alert(1)"), undefined);
  assert.equal(safeHref("data:text/html,hi"), undefined);
  assert.equal(safeHref("not a url"), undefined);
});

test("appendCardLinksHtml and stripTrailingCardLinksHtml preserve Drive cards alongside HTML", () => {
  const origin = "https://workspace.example";
  const body = "<div><strong>Review</strong> attached files:</div>";
  const cards = [{ file: "a/b", name: "Project brief" }, { file: "c", name: "Budget" }];
  const withCards = appendCardLinksHtml(body, cards, origin);
  assert.match(withCards, /href="https:\/\/workspace\.example\/#\/file\/a%2Fb"/);
  assert.deepEqual(stripTrailingCardLinksHtml(withCards, origin), { html: body, cards });
  // Ordinary links are not treated as Drive cards.
  const normal = '<div>See <a href="https://example.com">site</a></div><p><a href="https://example.com/other">Other</a></p>';
  assert.deepEqual(stripTrailingCardLinksHtml(normal, origin), { html: normal, cards: [] });
});
