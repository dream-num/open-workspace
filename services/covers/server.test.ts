import assert from "node:assert/strict";
import { test } from "node:test";
import { UNIVER_LICENSE } from "@open-workspace/core/license";
import { serveCovers } from "./server.ts";

test("reports a missing render page independently of the workspace", async (context) => {
  const service = serveCovers({ pageRoot: "/nonexistent/workspace-render-page" });
  context.after(() => service.close());
  const ready = await service.inject("/health/ready");
  assert.equal(ready.statusCode, 503);
  assert.deepEqual(ready.json(), { ready: false, reason: "page" });
});

test("renders a saved spreadsheet with the separate Chromium service", {
  skip: !process.env.WORKSPACE_RENDER_PAGE,
}, async (context) => {
  const service = serveCovers({ pageRoot: process.env.WORKSPACE_RENDER_PAGE!, license: UNIVER_LICENSE });
  context.after(() => service.close());
  assert.deepEqual((await service.inject("/health/ready")).json(), { ready: true });
  const sheet = { id: "sheet-one", name: "Budget", rowCount: 50, columnCount: 20, cellData: { 0: { 0: { v: "Travel", t: 1 } } } };
  const image = await service.inject({ method: "POST", url: "/cover/sheet", payload: {
    id: "book", name: "Budget", locale: "enUS", appVersion: "1.5.2", styles: {}, resources: [],
    sheetOrder: [sheet.id], sheets: { [sheet.id]: sheet },
  } });
  assert.equal(image.statusCode, 200, image.statusCode === 200 ? undefined : image.body);
  assert.equal(image.headers["content-type"], "image/png");
  assert.deepEqual([...image.rawPayload.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(image.rawPayload.readUInt32BE(16) >= 640 && image.rawPayload.readUInt32BE(20) >= 480);
});

/** Minimal valid single-page PDF with visible text, so the PDF cover test needs no external fixture. */
function samplePdf(text: string): Buffer {
  const stream = `BT /F1 28 Tf 72 700 Td (${text}) Tj ET`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, "ascii")} >>\nstream\n${stream}\nendstream\nendobj\n`,
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, "ascii"));
    out += obj;
  }
  const xref = Buffer.byteLength(out, "ascii");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "ascii");
}

test("renders page 1 of a PDF and refuses invalid PDF bytes with 422", {
  skip: !process.env.WORKSPACE_RENDER_PAGE && !process.env.UNIVER_RENDER_BROWSER,
}, async (context) => {
  const service = serveCovers({ pageRoot: process.env.WORKSPACE_RENDER_PAGE ?? "/nonexistent", license: UNIVER_LICENSE });
  context.after(() => service.close());
  const image = await service.inject({
    method: "POST",
    url: "/cover/pdf",
    headers: { "content-type": "application/pdf" },
    payload: samplePdf("Quarterly PDF Cover"),
  });
  assert.equal(image.statusCode, 200, image.statusCode === 200 ? undefined : image.body);
  assert.equal(image.headers["content-type"], "image/png");
  assert.deepEqual([...image.rawPayload.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(image.rawPayload.readUInt32BE(16) >= 640 && image.rawPayload.readUInt32BE(20) >= 640);

  const bad = await service.inject({
    method: "POST",
    url: "/cover/pdf",
    headers: { "content-type": "application/pdf" },
    payload: Buffer.from("not a pdf at all"),
  });
  assert.equal(bad.statusCode, 422);
});
