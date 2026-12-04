import assert from "node:assert/strict";
import { test } from "node:test";
import { openPresentation, presentationBlocked } from "./runs.ts";

/* Whether slides can be added to the open presentation, and at which saved revision (BP19, GEN-015). */

const surface = (presentation: object, edit = true) => ({
  moduleId: "office", providerId: "office.slide", viewState: { presentation }, selection: { slide: "s1" },
  resources: [{ may: { edit } }],
  contentRefs: [{ capability: "office.slide.read", input: { id: "f1" }, resource: { workspace: "w", type: "drive.file", id: "f1" }, description: "" }],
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
