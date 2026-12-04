import assert from "node:assert/strict";
import { test } from "node:test";
import { Ajv } from "ajv";
import {
  activePresentationPageId, applyPresentationOperation, callPresentationSchema, isPresentableKind,
  navigationOperationForPage, orderedPresentationOperations, pageSwitchTarget, PRESENTATION_DEFAULTS,
  PRESENTATION_OPERATIONS, presentationCapabilities, presentationEvents, presentationNarrationStateSchema,
  validatePresentationOperation,
} from "./call-presentation.ts";
import { actConditionProblems, actTargetProblems, CAPABILITY_ID } from "./capability.ts";
import { EVENT_TYPE } from "./event.ts";

const ajv = new Ajv();

test("whitelisted Univer view operations pass strict validation for every editor kind", () => {
  const validCases: Array<["slide" | "sheet" | "doc" | "smartdoc" | "pdf", { id: string; params: Record<string, unknown> }]> = [
    ["slide", { id: "slide.operation.set-active-slide", params: { unitId: "f1", subUnitId: "slide-2" } }],
    ["slide", { id: "slide.operation.set-zoom-ratio", params: { unitId: "f1", zoomRatio: 1.25 } }],
    ["slide", { id: "slides-ui.operation.set-pointer", params: { unitId: "f1", subUnitId: "slide-2", pointer: { x: 120.5, y: 240 } } }],
    ["slide", { id: "slides-ui.operation.set-pointer", params: { unitId: "f1", subUnitId: "slide-2", pointer: null } }],
    ["slide", { id: "slide.operation.presentation.go-to-slide", params: { slideId: "slide-4" } }],
    ["sheet", { id: "sheet.operation.set-worksheet-active", params: { unitId: "f1", subUnitId: "sheet-2" } }],
    ["sheet", { id: "sheet.operation.set-scroll", params: { unitId: "f1", sheetId: "sheet-2", offsetX: 0, offsetY: 12, sheetViewStartRow: 25, sheetViewStartColumn: 3 } }],
    ["sheet", { id: "sheet.operation.set-zoom-ratio", params: { unitId: "f1", subUnitId: "sheet-2", zoomRatio: 0.9 } }],
    ["sheet", { id: "sheet.operation.scroll-to-range", params: { unitId: "f1", range: { startRow: 5, startColumn: 1, endRow: 10, endColumn: 4 }, forceTop: true } }],
    ["doc", { id: "doc.operation.set-zoom-ratio", params: { unitId: "f1", zoomRatio: 1.1 } }],
    ["doc", { id: "doc.operation.set-scroll", params: { unitId: "f1", scrollX: 0, scrollY: 480 } }],
    ["smartdoc", { id: "doc.operation.set-scroll", params: { unitId: "f1", scrollX: 0, scrollY: 320 } }],
    ["pdf", { id: "pdf.operation.set-zoom-ratio", params: { zoomRatio: 1.5 } }],
    ["pdf", { id: "pdf.operation.set-page", params: { unitId: "f1", pageId: "page-3" } }],
  ];
  for (const [kind, op] of validCases) {
    const result = validatePresentationOperation(kind, "f1", op);
    assert.equal(result.ok, true, `${kind} ${op.id}: ${result.ok ? "" : result.reason}`);
  }
});

test("mutations, cross-editor operations, extra keys, mismatched unitId, bad numbers and oversized payloads are refused", () => {
  // Never allow mutations.
  assert.equal(validatePresentationOperation("sheet", "f1", { id: "sheet.mutation.set-range-values", params: { unitId: "f1" } }).ok, false);
  assert.equal(validatePresentationOperation("doc", "f1", { id: "doc.mutation.rich-text-editing", params: { unitId: "f1" } }).ok, false);
  assert.equal(validatePresentationOperation("slide", "f1", { id: "slide.mutation.add-slide-page", params: { unitId: "f1" } }).ok, false);
  // Cross-editor operation is rejected.
  assert.equal(validatePresentationOperation("slide", "f1", { id: "sheet.operation.set-worksheet-active", params: { unitId: "f1", subUnitId: "s1" } }).ok, false);
  // Relative step commands are never on the whitelist.
  assert.equal(validatePresentationOperation("slide", "f1", { id: "slide.operation.presentation.next", params: {} }).ok, false);
  // Mismatched unitId is rejected.
  assert.equal(validatePresentationOperation("slide", "f1", { id: "slide.operation.set-active-slide", params: { unitId: "other", subUnitId: "slide-2" } }).ok, false);
  // Unknown extra parameters are rejected.
  assert.equal(validatePresentationOperation("slide", "f1", { id: "slide.operation.set-active-slide", params: { unitId: "f1", subUnitId: "slide-2", extra: true } }).ok, false);
  // Out-of-bounds / non-finite numbers are rejected.
  assert.equal(validatePresentationOperation("doc", "f1", { id: "doc.operation.set-zoom-ratio", params: { unitId: "f1", zoomRatio: Number.NaN } }).ok, false);
  assert.equal(validatePresentationOperation("doc", "f1", { id: "doc.operation.set-zoom-ratio", params: { unitId: "f1", zoomRatio: 99 } }).ok, false);
  assert.equal(validatePresentationOperation("sheet", "f1", { id: "sheet.operation.set-scroll", params: { unitId: "f1", sheetId: "s1", offsetX: 0, offsetY: 0, sheetViewStartRow: -1, sheetViewStartColumn: 0 } }).ok, false);
  assert.equal(validatePresentationOperation("slide", "f1", { id: "slides-ui.operation.set-pointer", params: { unitId: "f1", subUnitId: "s1", pointer: { x: Infinity, y: 0 } } }).ok, false);
  // Oversized payload is rejected.
  const huge = "x".repeat(PRESENTATION_DEFAULTS.maxOperationBytes + 10);
  assert.equal(validatePresentationOperation("slide", "f1", { id: "slide.operation.set-active-slide", params: { unitId: "f1", subUnitId: huge } }).ok, false);
  assert.equal(isPresentableKind("slide"), true);
  assert.equal(isPresentableKind("folder"), false);
});

test("view state stores latest absolute operations, clears stale pointer on slide change, and replays in order", () => {
  let state = applyPresentationOperation(undefined, { id: "slides-ui.operation.set-pointer", params: { unitId: "f1", subUnitId: "slide-1", pointer: { x: 10, y: 20 } } }, 100);
  state = applyPresentationOperation(state, { id: "slide.operation.set-active-slide", params: { unitId: "f1", subUnitId: "slide-1" } }, 200);
  assert.deepEqual(orderedPresentationOperations(state).map((op) => op.id), [
    "slide.operation.set-active-slide",
    "slides-ui.operation.set-pointer",
  ]);
  // Moving to slide-2 clears the stale pointer on slide-1.
  state = applyPresentationOperation(state, { id: "slide.operation.set-active-slide", params: { unitId: "f1", subUnitId: "slide-2" } }, 300);
  assert.equal(state.revision, 3);
  assert.deepEqual(orderedPresentationOperations(state).map((op) => op.id), ["slide.operation.set-active-slide"]);
  assert.equal(PRESENTATION_OPERATIONS.slide.includes("slide.operation.set-active-slide"), true);
});

test("presentation capabilities, events, and schemas compile and validate cleanly", () => {
  const validatePresentation = ajv.compile(callPresentationSchema);
  assert.equal(validatePresentation({
    file: { id: "f1", name: "Q3 Deck", kind: "slide" },
    presenter: { participant: "p1", user: "u1", name: "Ada", kind: "person" },
    since: 1000,
    view: {
      operations: { "slide.operation.set-active-slide": { id: "slide.operation.set-active-slide", params: { unitId: "f1", subUnitId: "s2" } } },
      revision: 1,
      updatedAt: 1050,
    },
  }), true);
  for (const def of Object.values(presentationCapabilities)) {
    assert.match(def.id, CAPABILITY_ID);
    assert.deepEqual(actConditionProblems(def.acts, def.input), []);
    assert.deepEqual(actTargetProblems(def.acts, def.input), []);
    for (const keyword of ["oneOf", "anyOf", "allOf"]) {
      assert.equal(keyword in def.input, false, `${def.id} exposes top-level ${keyword}`);
    }
    ajv.compile(def.input);
    ajv.compile(def.output);
  }
  for (const ev of presentationEvents) {
    assert.match(ev.type, EVENT_TYPE);
    ajv.compile(ev.data);
    assert.deepEqual(Object.keys(ev.data.properties as object).filter((field) => /text|caption|words|notes/i.test(field)), [], ev.type);
  }
  const validateNarration = ajv.compile(presentationNarrationStateSchema);
  assert.equal(validateNarration({ active: true, pageId: "s1", pageNumber: 1, totalPages: 3, source: "notes", utterance: "u1", updatedAt: 1000 }), true);
  assert.equal(validateNarration({ active: false, ended: "barge_in", updatedAt: 2000 }), true);
  assert.equal(validateNarration({ active: true, text: "leaked", updatedAt: 1000 }), false);
});

test("page navigation and active page helpers work across slide, sheet, pdf and doc kinds", () => {
  const slideOp = navigationOperationForPage("slide", "f1", "s2")!;
  assert.equal(validatePresentationOperation("slide", "f1", slideOp).ok, true);
  assert.equal(pageSwitchTarget(slideOp), "s2");
  const slideView = applyPresentationOperation(undefined, slideOp, 100);
  assert.equal(activePresentationPageId("slide", slideView), "s2");

  const sheetOp = navigationOperationForPage("sheet", "f1", "sh2")!;
  assert.equal(validatePresentationOperation("sheet", "f1", sheetOp).ok, true);
  assert.equal(activePresentationPageId("sheet", applyPresentationOperation(undefined, sheetOp, 100)), "sh2");

  const pdfOp = navigationOperationForPage("pdf", "f1", "p3")!;
  assert.equal(validatePresentationOperation("pdf", "f1", pdfOp).ok, true);
  assert.equal(activePresentationPageId("pdf", applyPresentationOperation(undefined, pdfOp, 100)), "p3");

  assert.equal(navigationOperationForPage("doc", "f1", "body"), undefined);
  assert.equal(pageSwitchTarget({ id: "slide.operation.set-zoom-ratio", params: { unitId: "f1", zoomRatio: 1.5 } }), undefined);
});
