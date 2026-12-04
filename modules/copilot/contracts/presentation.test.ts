import assert from "node:assert/strict";
import { test } from "node:test";
import { documentBlocked, openDocument, openPresentation, presentationBlocked } from "./runs.ts";

/* Whether slides or drafts can be added to the open file, and at which saved revision (BP19, GEN-015). */

const surface = (presentation: object, edit = true) => ({
  moduleId: "office", providerId: "office.slide", viewState: { presentation }, selection: { slide: "s1" },
  resources: [{ may: { edit } }],
  contentRefs: [{ capability: "office.slide.read", input: { id: "f1" }, resource: { workspace: "w", type: "drive.file", id: "f1" }, description: "" }],
});

const docSurface = (document: object, opts: { kind?: "doc" | "smartdoc"; edit?: boolean; protected?: boolean } = {}) => ({
  moduleId: "office", providerId: `office.${opts.kind ?? "doc"}`, viewState: { document },
  resources: [{ may: { edit: opts.edit ?? true }, ...(opts.protected ? { protected: true } : {}) }],
  contentRefs: [{ capability: "office.doc.read", input: { id: "d1" }, resource: { workspace: "w", type: "drive.file", id: "d1" }, description: "" }],
});

test("a saved, editable presentation on the collaboration service is open at its revision", () => {
  assert.equal(presentationBlocked(surface({ revision: 7 })), undefined);
  assert.deepEqual(openPresentation(surface({ revision: 7 })), { workspace: "w", id: "f1", revision: 7, slide: "s1" });
});

test("otherwise the reason is given: read only, changes still being saved, or a snapshot", () => {
  assert.equal(presentationBlocked(surface({ revision: 7 }, false)), "readOnly");
  assert.equal(presentationBlocked(surface({ unsaved: true })), "unsaved");
  assert.equal(openPresentation(surface({ unsaved: true })), undefined);
  assert.equal(presentationBlocked(surface({ standalone: true })), "standalone");
  assert.equal(presentationBlocked({ moduleId: "office", providerId: "office.slide" }), "standalone");
  assert.equal(presentationBlocked({ moduleId: "office", providerId: "office.doc" }), undefined, "not a presentation");
});

test("a saved, editable doc or smartdoc on the collaboration service is open at its revision", () => {
  assert.equal(documentBlocked(docSurface({ revision: 4, beforeParagraph: "p1" })), undefined);
  assert.deepEqual(openDocument(docSurface({ revision: 4, beforeParagraph: "p1" })), { workspace: "w", id: "d1", revision: 4, beforeParagraph: "p1" });
  assert.equal(documentBlocked(docSurface({ revision: 2 }, { kind: "smartdoc" })), undefined);
  assert.deepEqual(openDocument(docSurface({ revision: 2 }, { kind: "smartdoc" })), { workspace: "w", id: "d1", revision: 2 });
});

test("a document draft is blocked with the reason when protected, read only, unsaved or standalone", () => {
  assert.equal(documentBlocked(docSurface({ revision: 4 }, { protected: true })), "protected");
  assert.equal(documentBlocked(docSurface({ revision: 4 }, { edit: false })), "readOnly");
  assert.equal(documentBlocked(docSurface({ unsaved: true })), "unsaved");
  assert.equal(openDocument(docSurface({ unsaved: true })), undefined);
  assert.equal(documentBlocked(docSurface({ standalone: true })), "standalone");
  assert.equal(documentBlocked({ moduleId: "office", providerId: "office.doc" }), "standalone");
  assert.equal(documentBlocked({ moduleId: "office", providerId: "office.slide" }), undefined, "not a document");
});
