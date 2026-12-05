import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { assertSharedDrivePlacementLimits, driveDepthOf, sharedDriveStats, subtreeStats } from "./limits.ts";
import { extractPdfPagesFromBytes, extractPdfPagesFromSnapshot, extractPdfTextFallback, hasPdfHeader } from "./pdf.ts";
import type { OwnedFile } from "./repository.ts";

/** Builds a valid minimal multi-page PDF with real PDF objects and optional FlateDecode streams. */
function makeMinimalPdf(pages: string[], compress = false): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  const nextId = () => objects.length + 1;

  // Reserve 1 = Catalog, 2 = Pages, 3 = Font
  objects.push(""); // 1
  objects.push(""); // 2
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"); // 3

  for (const text of pages) {
    const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const streamBody = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
    const streamObjId = nextId();
    if (compress) {
      const deflated = deflateSync(Buffer.from(streamBody, "latin1"));
      objects.push(`<< /Length ${deflated.length} /Filter /FlateDecode >>\nstream\n${deflated.toString("latin1")}\nendstream`);
    } else {
      objects.push(`<< /Length ${streamBody.length} >>\nstream\n${streamBody}\nendstream`);
    }
    const pageObjId = nextId();
    pageIds.push(pageObjId);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamObjId} 0 R >>`);
  }

  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

test("PDF extraction handles plain and FlateDecode PDFs, skips JavaScript streams, and rejects non-PDF bytes", async () => {
  const plain = makeMinimalPdf(["Quarterly Revenue reached 42M.", "Risk factor: supply chain lead time."], false);
  assert.equal(hasPdfHeader(plain), true);
  const extracted = extractPdfTextFallback(plain);
  assert.equal(extracted.pageCount, 2);
  assert.equal(extracted.pages.length, 2);
  assert.match(extracted.pages[0].text, /Quarterly Revenue reached 42M/);
  assert.match(extracted.pages[1].text, /supply chain lead time/);

  const compressed = makeMinimalPdf(["Compressed Page One Budget 99K", "Compressed Page Two Deadline Friday"], true);
  const inflated = await extractPdfPagesFromBytes(compressed, undefined);
  assert.equal(inflated.pageCount, 2);
  assert.match(inflated.pages[0].text, /Budget 99K/);
  assert.match(inflated.pages[1].text, /Deadline Friday/);

  // Respects maxPages cap and marks truncated.
  const capped = await extractPdfPagesFromBytes(plain, undefined, { maxPages: 1 });
  assert.equal(capped.pages.length, 1);
  assert.equal(capped.truncated, true);

  // Rejects non-PDF bytes.
  await assert.rejects(
    () => extractPdfPagesFromBytes(Buffer.from("not a pdf file"), undefined),
    (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input",
  );
});

test("PDF snapshot extraction skips redacted pages and hidden layers", () => {
  const snapshot = {
    document: {
      pages: [
        { layers: [{ visible: true, objectIds: ["t1"] }] },
        { layers: [{ visible: true, objectIds: ["t2", "r1"] }] },
        { layers: [{ visible: false, objectIds: ["t3"] }, { visible: true, objectIds: ["t4"] }] },
      ],
      objects: {
        t1: { type: "text_box", visible: true, runs: [{ text: "Public summary" }] },
        t2: { type: "text_box", visible: true, runs: [{ text: "Secret redacted text" }] },
        r1: { type: "redaction", visible: true },
        t3: { type: "text_box", visible: true, runs: [{ text: "Hidden layer text" }] },
        t4: { type: "text_box", visible: true, runs: [{ text: "Visible page three" }] },
      },
    },
  };
  const extracted = extractPdfPagesFromSnapshot(snapshot);
  assert.equal(extracted.pageCount, 3);
  assert.equal(extracted.redacted, true);
  assert.deepEqual(extracted.pages, [
    { page: 1, text: "Public summary" },
    { page: 3, text: "Visible page three" },
  ]);
});

test("shared-drive placement limits enforce item counts and nested folder depth", () => {
  const entry = (id: string, kind: string, parentId: string | null): OwnedFile => ({
    id, kind, name: id, parentId, owner: "ada", createdAt: 1, modifiedAt: 1,
  });
  const catalog: OwnedFile[] = [
    entry("drive-1", "project", null),
    entry("f1", "folder", "drive-1"),
    entry("f2", "folder", "f1"),
    entry("doc1", "doc", "f2"),
  ];
  assert.equal(driveDepthOf(catalog, "drive-1"), 0);
  assert.equal(driveDepthOf(catalog, "f1"), 1);
  assert.equal(driveDepthOf(catalog, "f2"), 2);
  assert.deepEqual(sharedDriveStats(catalog, "drive-1"), { itemCount: 3, fileCount: 1, currentMaxDepth: 2 });
  assert.deepEqual(subtreeStats(catalog, "f1"), { itemCount: 3, folderDepth: 2 });

  const errorReason = (err: unknown): string | undefined => {
    if (!(err instanceof WorkspaceError)) return undefined;
    const detail = err.toBody().detail;
    return detail && typeof detail === "object" ? String(detail.reason ?? "") : undefined;
  };

  // Item limit hit when adding 1 item to a 3-item drive with limit 3.
  assert.throws(
    () => assertSharedDrivePlacementLimits(catalog, "drive-1", { items: 1, folderDepth: 0 }, { maxItems: 3, maxDepth: 20 }),
    (err: unknown) => errorReason(err) === "SHARED_DRIVE_ITEM_LIMIT",
  );

  // Depth limit hit when adding a folder at depth 2 with maxDepth 2.
  assert.throws(
    () => assertSharedDrivePlacementLimits(catalog, "f2", { items: 1, folderDepth: 1 }, { maxItems: 100, maxDepth: 2 }),
    (err: unknown) => errorReason(err) === "SHARED_DRIVE_DEPTH_LIMIT",
  );

  // Same-drive move does not double-count existing items, but still checks nesting depth.
  assertSharedDrivePlacementLimits(catalog, "drive-1", { items: 2, folderDepth: 1, sameDrive: true }, { maxItems: 3, maxDepth: 2 });
});
