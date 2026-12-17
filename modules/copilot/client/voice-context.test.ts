import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatVoiceContext } from "./voice-context.ts";

const format = {
  contextRange: (label: string, detail: string) => `${label} · ${detail}`,
  selectedText: () => "Selected text",
  selectedElement: () => "Selected element",
  contextFiles: (count: number) => `${count} files`,
};

describe("formatVoiceContext", () => {
  it("appends spreadsheet A1 selection range to the active document title", () => {
    const label = formatVoiceContext({
      moduleId: "sheets",
      providerId: "office.sheet",
      resources: [{ workspace: "acme", type: "drive.file", id: "f1" }],
      selection: { sheet: "Sheet1", sheetId: "s1", range: "B2:E6" },
    }, { tabTitle: "Q4 Budget", appLabel: "Sheets", format });
    assert.equal(label, "Q4 Budget · B2:E6");
  });

  it("marks selected text on document editors and selected elements on slides", () => {
    const docLabel = formatVoiceContext({
      moduleId: "docs",
      providerId: "office.doc",
      resources: [{ workspace: "acme", type: "drive.file", id: "d1" }],
      selection: { start: 12, end: 48 },
    }, { tabTitle: "Product Memo", appLabel: "Docs", format });
    assert.equal(docLabel, "Product Memo · Selected text");

    const collapsedDoc = formatVoiceContext({
      moduleId: "docs",
      providerId: "office.doc",
      resources: [{ workspace: "acme", type: "drive.file", id: "d1" }],
      selection: { start: 12, end: 12 },
    }, { tabTitle: "Product Memo", appLabel: "Docs", format });
    assert.equal(collapsedDoc, "Product Memo");

    const slideLabel = formatVoiceContext({
      moduleId: "slides",
      providerId: "office.slide",
      resources: [{ workspace: "acme", type: "drive.file", id: "p1" }],
      selection: { slide: "slide-2", element: "shape-7" },
    }, { tabTitle: "Board Deck", appLabel: "Slides", format });
    assert.equal(slideLabel, "Board Deck · Selected element");
  });

  it("formats multi-file Drive selections and falls back to app names", () => {
    const driveLabel = formatVoiceContext({
      moduleId: "drive",
      providerId: "drive.documents",
      resources: [
        { workspace: "acme", type: "drive.file", id: "f1" },
        { workspace: "acme", type: "drive.file", id: "f2" },
        { workspace: "acme", type: "drive.file", id: "f3" },
      ],
    }, { tabTitle: "Drive", appLabel: "Drive", format });
    assert.equal(driveLabel, "3 files");

    const chatLabel = formatVoiceContext({
      moduleId: "chat",
      providerId: "workspace.general",
      resources: [],
    }, { tabTitle: "Chat", appLabel: "Chat", format });
    assert.equal(chatLabel, "Chat");
  });
});
