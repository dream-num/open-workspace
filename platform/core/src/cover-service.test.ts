import assert from "node:assert/strict";
import { test } from "node:test";
import { COVER_CROP, coverServiceRoutes, coverTargetFor, coverUnits, routes } from "./api.ts";

test("a renderer mounted below a prefix can serve every existing Workspace cover unit", () => {
  const base = new URL("https://renderer.example/services/preview/");
  assert.equal(new URL(coverServiceRoutes.ready, base).pathname, "/services/preview/health/ready");
  for (const unit of coverUnits) {
    assert.equal(new URL(coverServiceRoutes.render(unit), base).pathname, `/services/preview/cover/${unit}`);
    assert.equal(routes.cover(unit), `/workspace-api/cover/${unit}`);
  }
  assert.equal(new URL(coverServiceRoutes.renderPdf, base).pathname, "/services/preview/cover/pdf");
  assert.equal(routes.fileCover("file-1"), "/workspace-api/files/file-1/cover");
  assert.equal(COVER_CROP, "X-Cover-Crop");
});

test("coverTargetFor resolves native Univer files, PDFs, and Office/PDF uploads", () => {
  assert.deepEqual(coverTargetFor({ kind: "doc" }), { render: "doc", unit: "doc" });
  assert.deepEqual(coverTargetFor({ kind: "smartdoc" }), { render: "doc", unit: "doc" });
  assert.deepEqual(coverTargetFor({ kind: "sheet" }), { render: "sheet", unit: "sheet" });
  assert.deepEqual(coverTargetFor({ kind: "slide" }), { render: "slide", unit: "slide", whole: true });
  assert.deepEqual(coverTargetFor({ kind: "base" }), { render: "base", unit: "base" });
  assert.deepEqual(coverTargetFor({ kind: "board" }), { render: "board", unit: "board", whole: true, ownBackground: true });
  assert.deepEqual(coverTargetFor({ kind: "pdf" }), { render: "pdf", unit: "doc" });
  assert.deepEqual(coverTargetFor({ kind: "upload", name: "Budget.xlsx" }), { render: "sheet", unit: "sheet" });
  assert.deepEqual(coverTargetFor({ kind: "upload", name: "Report.DOCX" }), { render: "doc", unit: "doc" });
  assert.deepEqual(coverTargetFor({ kind: "upload", name: "Deck.pptx" }), { render: "slide", unit: "slide", whole: true });
  assert.deepEqual(coverTargetFor({ kind: "upload", name: "Handbook.pdf" }), { render: "pdf", unit: "doc" });
  assert.deepEqual(coverTargetFor({ kind: "upload", name: "data", mediaType: "application/pdf" }), { render: "pdf", unit: "doc" });
  assert.equal(coverTargetFor({ kind: "upload", name: "photo.png", mediaType: "image/png" }), undefined);
  assert.equal(coverTargetFor({ kind: "folder", name: "Work" }), undefined);
});
