import assert from "node:assert/strict";
import { test } from "node:test";
import { isPinnedAnchor, passageAnchorHref } from "@open-workspace/core/anchors";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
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
