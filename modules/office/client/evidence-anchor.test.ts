import assert from "node:assert/strict";
import { test } from "node:test";
import { findQuoteInText, isPinnedAnchor, passageAnchorHref } from "@open-workspace/core/anchors";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { QUOTE_CONTEXT_MAX_CHARS } from "@open-workspace/core/knowledge";
import {
  buildBaseRecordEvidenceTarget,
  buildDocParagraphEvidenceTarget,
  buildOfficeCommentEvidenceTarget,
  buildSheetCellEvidenceTarget,
  extractDocParagraphFromStream,
  formatBaseRecordSummary,
} from "./evidence-anchor.ts";

test("Office comment target builds canonical comment PinnedAnchor with quote", () => {
  const target = buildOfficeCommentEvidenceTarget({
    workspace: "default",
    fileId: "file-sheet-1",
    fileName: "Q1 Pricing Sheet",
    subUnitId: "sheet-01",
    threadId: "thread-7",
    commentId: "comment-9",
    text: "85% is fine for this order only, paid annually in advance.",
    revision: "5",
  });

  assert.equal(isPinnedAnchor(target.anchor), true);
  assert.equal(target.anchor.resource.type, FILE_RESOURCE_TYPE);
  assert.equal(target.anchor.resource.id, "file-sheet-1");
  assert.equal(target.anchor.anchor.kind, "comment");
  if (target.anchor.anchor.kind !== "comment") throw new Error("Expected comment anchor");
  assert.equal(target.anchor.anchor.subUnitId, "sheet-01");
  assert.equal(target.anchor.anchor.threadId, "thread-7");
  assert.equal(target.anchor.anchor.commentId, "comment-9");
  assert.equal(target.anchor.anchor.quote?.exact, "85% is fine for this order only, paid annually in advance.");
  assert.equal(target.quote?.exact, "85% is fine for this order only, paid annually in advance.");
  assert.equal(target.sourceApp, "office");
});

test("Sheet cell target builds canonical cell PinnedAnchor with 0-based coordinates and cell quote", () => {
  const target = buildSheetCellEvidenceTarget({
    workspace: "default",
    fileId: "file-sheet-1",
    fileName: "Pricing Model",
    sheetId: "sheet-01",
    sheetName: "Summary",
    row: 2,
    column: 1,
    a1: "B3",
    cellText: "85% renewal margin",
    revision: "1733700002000",
  });

  assert.equal(isPinnedAnchor(target.anchor), true);
  assert.equal(target.anchor.anchor.kind, "cell");
  if (target.anchor.anchor.kind !== "cell") throw new Error("Expected cell anchor");
  assert.equal(target.anchor.anchor.sheetId, "sheet-01");
  assert.equal(target.anchor.anchor.row, 2);
  assert.equal(target.anchor.anchor.column, 1);
  assert.equal(target.anchor.anchor.quote?.exact, "85% renewal margin");
  assert.equal(target.title, "Pricing Model · Summary!B3");
  assert.match(passageAnchorHref(target.anchor.resource, target.anchor.anchor) ?? "", /anchorKind=cell/);
});

test("Doc paragraph extraction and target build canonical paragraph PinnedAnchor with UTF-16 offset and quote context", () => {
  const stream = "Executive Summary\rLegal approves the 12% cap for Q1 renewals.\rNext steps follow.\r\n";
  const secondParaStart = stream.indexOf("Legal approves");
  const extracted = extractDocParagraphFromStream(stream, secondParaStart + 5, secondParaStart + 5);
  assert.ok(extracted);
  assert.equal(extracted.start, secondParaStart);
  assert.equal(extracted.text, "Legal approves the 12% cap for Q1 renewals.");
  assert.ok(extracted.prefix?.includes("Executive Summary"));
  assert.ok(extracted.suffix?.includes("Next steps"));

  const target = buildDocParagraphEvidenceTarget({
    workspace: "default",
    fileId: "file-doc-1",
    fileName: "Renewal Policy Memo",
    start: extracted.start,
    text: extracted.text,
    prefix: extracted.prefix,
    suffix: extracted.suffix,
    revision: "3",
  });

  assert.equal(isPinnedAnchor(target.anchor), true);
  assert.equal(target.anchor.anchor.kind, "paragraph");
  if (target.anchor.anchor.kind !== "paragraph") throw new Error("Expected paragraph anchor");
  assert.equal(target.anchor.anchor.start, secondParaStart);
  assert.equal(target.anchor.anchor.quote?.exact, "Legal approves the 12% cap for Q1 renewals.");
  assert.equal(target.quote?.exact, "Legal approves the 12% cap for Q1 renewals.");
  assert.match(passageAnchorHref(target.anchor.resource, target.anchor.anchor) ?? "", /anchorKind=paragraph/);

  // Highlighted sub-span selection anchors at exact selection offset.
  const spanStart = stream.indexOf("12% cap");
  const selected = extractDocParagraphFromStream(stream, spanStart, spanStart + "12% cap".length);
  assert.ok(selected);
  assert.equal(selected.start, spanStart);
  assert.equal(selected.text, "12% cap");
});

test("Doc paragraph extraction preserves newlines across \\r-separated repeated paragraphs, multi-paragraph selections, and astral emoji boundaries", () => {
  // 1. Repeated identical paragraphs separated by `\r`: prefix/suffix preserve `\n` so findQuoteInText disambiguates accurately.
  const repeated = "Alpha intro\rApproved 12% cap.\rAlpha outro\rBeta intro\rApproved 12% cap.\rBeta outro\r\n";
  const secondIdx = repeated.lastIndexOf("Approved 12% cap.");
  const extractedSecond = extractDocParagraphFromStream(repeated, secondIdx + 3, secondIdx + 3);
  assert.ok(extractedSecond);
  assert.equal(extractedSecond.start, secondIdx);
  assert.ok(extractedSecond.prefix?.endsWith("Beta intro\n"), `expected newline prefix, got ${JSON.stringify(extractedSecond.prefix)}`);
  assert.ok(extractedSecond.suffix?.startsWith("\nBeta outro"), `expected newline suffix, got ${JSON.stringify(extractedSecond.suffix)}`);

  const normalizedStream = repeated.replace(/\r\n?/gu, "\n");
  const target = buildDocParagraphEvidenceTarget({
    workspace: "default",
    fileId: "file-doc-2",
    start: extractedSecond.start,
    text: extractedSecond.text,
    prefix: extractedSecond.prefix,
    suffix: extractedSecond.suffix,
  });
  assert.ok(target.quote);
  const found = findQuoteInText(normalizedStream, target.quote);
  assert.ok(found);
  assert.equal(found.start, normalizedStream.lastIndexOf("Approved 12% cap."));

  // 2. Multi-paragraph selection with leading/trailing spaces & `\r` adjusts start offset and preserves `\n`.
  const multiStart = repeated.indexOf("Alpha outro") - 1; // includes leading `\r`
  const multiEnd = repeated.indexOf("Beta intro") + "Beta intro".length + 1; // includes trailing `\r`
  const multi = extractDocParagraphFromStream(repeated, multiStart, multiEnd);
  assert.ok(multi);
  assert.equal(multi.start, repeated.indexOf("Alpha outro"));
  assert.equal(multi.text, "Alpha outro\nBeta intro");
  assert.ok(multi.prefix?.endsWith("Approved 12% cap.\n"));
  assert.ok(multi.suffix?.startsWith("\nApproved 12% cap."));

  // 3. Astral emoji (surrogate pairs) straddling the context slice boundary never produce lone surrogates.
  const emoji = "\u{1F680}";
  const halfWindow = QUOTE_CONTEXT_MAX_CHARS + 2; // 34 emojis = 68 UTF-16 units = QUOTE_CONTEXT_MAX_CHARS*2+4
  const before = `X${emoji.repeat(halfWindow + 4)}`;
  const middle = "Target clause";
  const after = `${emoji.repeat(halfWindow + 4)}Y`;
  const emojiStream = `${before}\r${middle}\r${after}\r\n`;
  const midOffset = emojiStream.indexOf(middle);
  const emojiExtracted = extractDocParagraphFromStream(emojiStream, midOffset, midOffset + middle.length);
  assert.ok(emojiExtracted?.prefix);
  assert.ok(emojiExtracted?.suffix);
  const hasLoneSurrogate = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(s);
  assert.equal(hasLoneSurrogate(emojiExtracted.prefix), false);
  assert.equal(hasLoneSurrogate(emojiExtracted.suffix), false);
});

test("Sheet cell target derives single-cell A1 label from row/column when multi-cell a1 is omitted", () => {
  const target = buildSheetCellEvidenceTarget({
    workspace: "default",
    fileId: "file-sheet-2",
    fileName: "Forecast",
    sheetId: "sheet-01",
    sheetName: "Q2",
    row: 4,
    column: 2,
    cellText: "15%",
  });
  assert.equal(target.title, "Forecast · Q2!C5");
});

test("Smart-table / Base record target builds canonical baseRecord PinnedAnchor with top-level summary quote", () => {
  const summary = formatBaseRecordSummary(
    [
      { id: "fld-name", name: "Account" },
      { id: "fld-discount", name: "Discount" },
      { id: "fld-status", name: "Status" },
    ],
    {
      "fld-name": "Acme Corp",
      "fld-discount": "12%",
      "fld-status": { label: "Approved" },
    },
    "fld-name",
  );
  assert.equal(summary, "Acme Corp · Discount: 12% · Status: Approved");

  const target = buildBaseRecordEvidenceTarget({
    workspace: "default",
    fileId: "file-base-1",
    fileName: "Deal Pipeline",
    tableId: "tbl-deals",
    tableName: "Deals",
    recordId: "rec-acme",
    summary,
    revision: "1733700003000",
  });

  assert.equal(isPinnedAnchor(target.anchor), true);
  assert.equal(target.anchor.anchor.kind, "baseRecord");
  assert.deepEqual(target.anchor.anchor, {
    kind: "baseRecord",
    tableId: "tbl-deals",
    recordId: "rec-acme",
  });
  assert.equal(target.quote?.exact, "Acme Corp · Discount: 12% · Status: Approved");
  assert.equal(target.title, "Deal Pipeline · Deals");
});
