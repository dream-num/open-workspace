import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

/*
 * Pure upload classification helpers in uploads.ts: format badges, Office preview eligibility,
 * viewer routing, color tone and editor conversion matching.
 */

const uploadsUrl = new URL("./uploads.ts", import.meta.url).href;

// uploads.ts imports ./apps (bundler extensionless path) and ./ui/icons (TSX icon barrel).
// Stub those two modules while loading uploads.ts so Node's test runner executes the real helpers.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === uploadsUrl) {
      if (specifier === "./apps") return { url: "mock:client-core-apps", shortCircuit: true };
      if (specifier === "./ui/icons") return { url: "mock:client-core-icons", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:client-core-apps") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const fileKinds = () => [
          { id: "doc", converts: ["docx", "doc"], convertsOnUpload: ["docx", "doc"] },
          { id: "smartdoc", converts: ["docx", "doc"] },
          { id: "sheet", converts: ["xlsx", "xls", "csv", "tsv"], convertsOnUpload: ["xlsx", "xls"] },
          { id: "smarttable", converts: ["xlsx", "xls", "csv", "tsv"] },
          { id: "slide", converts: ["pptx", "ppt"], convertsOnUpload: ["pptx", "ppt"] },
          { id: "pdf", converts: ["pdf"] },
        ];`,
      };
    }
    if (url === "mock:client-core-icons") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "File", "FileArchive", "FileAudio", "FileCode", "FileImage",
          "FileText", "FileVideo", "FileType", "Sheet", "Slideshow",
        ].map((name) => `export function ${name}() { return null; }`).join("\n"),
      };
    }
    return nextLoad(url, context);
  },
});

const {
  convertsOnUpload,
  editorsFor,
  extension,
  isOfficePreviewable,
  officeFormatLabel,
  uploadIcon,
  uploadTone,
  viewerFor,
} = await import("./uploads.ts");

hooks.deregister();

test("extension extracts the lowercase suffix and ignores paths without one", () => {
  assert.equal(extension("Quarterly-Report.XLSX"), "xlsx");
  assert.equal(extension("archive.tar.gz"), "gz");
  assert.equal(extension("README"), "");
  assert.equal(extension("folder.with.dots/file"), "");
  assert.equal(extension("folder.with.dots\\file"), "");
});

test("officeFormatLabel returns uppercase format badges for Office, delimited and PDF uploads", () => {
  assert.equal(officeFormatLabel({ name: "prices.xlsx" }), "XLSX");
  assert.equal(officeFormatLabel({ name: "legacy.XLS" }), "XLS");
  assert.equal(officeFormatLabel({ name: "proposal.docx" }), "DOCX");
  assert.equal(officeFormatLabel({ name: "memo.doc" }), "DOC");
  assert.equal(officeFormatLabel({ name: "deck.pptx" }), "PPTX");
  assert.equal(officeFormatLabel({ name: "slides.ppt" }), "PPT");
  assert.equal(officeFormatLabel({ name: "stock.csv" }), "CSV");
  assert.equal(officeFormatLabel({ name: "export.tsv" }), "TSV");
  assert.equal(officeFormatLabel({ name: "contract.pdf" }), "PDF");
  assert.equal(officeFormatLabel({ name: "scan", mediaType: "application/pdf" }), "PDF");

  assert.equal(officeFormatLabel({ name: "photo.png", mediaType: "image/png" }), undefined);
  assert.equal(officeFormatLabel({ name: "notes.md", mediaType: "text/markdown" }), undefined);
  assert.equal(officeFormatLabel({ name: "archive.zip" }), undefined);
});

test("isOfficePreviewable matches only Office binaries rendered by the read-only Univer preview", () => {
  for (const name of ["a.docx", "b.DOC", "c.xlsx", "d.XLS", "e.pptx", "f.PPT"]) {
    assert.equal(isOfficePreviewable({ name }), true, name);
  }
  for (const name of ["stock.csv", "table.tsv", "contract.pdf", "notes.md", "photo.png", "plain.txt", "bundle.zip"]) {
    assert.equal(isOfficePreviewable({ name }), false, name);
  }
});

test("viewerFor chooses by extension first and media type second", () => {
  assert.equal(viewerFor({ name: "notes.md" }), "markdown");
  assert.equal(viewerFor({ name: "report.pdf" }), "pdf");
  assert.equal(viewerFor({ name: "scan", mediaType: "application/pdf" }), "pdf");
  assert.equal(viewerFor({ name: "logo.svg" }), "image");
  assert.equal(viewerFor({ name: "clip.mp4" }), "video");
  assert.equal(viewerFor({ name: "voice.mp3" }), "audio");
  assert.equal(viewerFor({ name: "stock.csv" }), "text");
  assert.equal(viewerFor({ name: "prices.xlsx" }), "none");
  assert.equal(viewerFor({ name: "proposal.docx" }), "none");
  assert.equal(viewerFor({ name: "deck.pptx" }), "none");
});

test("uploadTone and uploadIcon classify Office formats, PDFs, media and plain files", () => {
  assert.equal(uploadTone({ name: "prices.xlsx" }), "sheet");
  assert.equal(uploadTone({ name: "stock.csv" }), "sheet");
  assert.equal(uploadTone({ name: "proposal.docx" }), "doc");
  assert.equal(uploadTone({ name: "deck.pptx" }), "slide");
  assert.equal(uploadTone({ name: "contract.pdf" }), "pdf");
  assert.equal(uploadTone({ name: "photo.png" }), "media");
  assert.equal(uploadTone({ name: "notes.txt" }), "plain");

  assert.equal(uploadIcon({ name: "prices.xlsx" }).name, "Sheet");
  assert.equal(uploadIcon({ name: "proposal.docx" }).name, "FileText");
  assert.equal(uploadIcon({ name: "deck.pptx" }).name, "Slideshow");
  assert.equal(uploadIcon({ name: "bundle.zip" }).name, "FileArchive");
  assert.equal(uploadIcon({ name: "contract.pdf" }).name, "FileType");
});

test("editorsFor and convertsOnUpload match Office files while keeping CSV and PDF unconverted by default", () => {
  assert.deepEqual(editorsFor({ name: "prices.xlsx" }), ["sheet", "smarttable"]);
  assert.deepEqual(editorsFor({ name: "proposal.docx" }), ["doc", "smartdoc"]);
  assert.deepEqual(editorsFor({ name: "deck.pptx" }), ["slide"]);
  assert.deepEqual(editorsFor({ name: "stock.csv" }), ["sheet", "smarttable"]);
  assert.deepEqual(editorsFor({ name: "contract.pdf" }), ["pdf"]);
  assert.deepEqual(editorsFor({ name: "photo.png" }), []);

  assert.equal(convertsOnUpload("prices.xlsx"), "sheet");
  assert.equal(convertsOnUpload("proposal.docx"), "doc");
  assert.equal(convertsOnUpload("deck.pptx"), "slide");
  assert.equal(convertsOnUpload("stock.csv"), undefined);
  assert.equal(convertsOnUpload("contract.pdf"), undefined);
});
