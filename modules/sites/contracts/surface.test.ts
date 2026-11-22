import assert from "node:assert/strict";
import { test } from "node:test";
import { describeSiteSurface, PUBLISHED_SITE } from "./index.ts";

test("Sites describes the open Site for an assistant by reference, with how to read its page (COP-03)", () => {
  const described = describeSiteSurface({ workspace: "default", site: "s1", name: "Equipment Borrowing", version: 4, page: "index.html", binding: "Equipment", published: 2 });
  assert.equal(described.providerId, "sites.editor");
  assert.deepEqual(described.resources.map((resource) => resource.type), ["drive.file", PUBLISHED_SITE]);
  assert.deepEqual(described.selection, { page: "index.html", binding: "Equipment" });
  assert.deepEqual(described.contentRefs.map((reference) => reference.capability), ["sites.file.read", "sites.project.get", "sites.binding.get"]);
  // It names what to read and carries none of it: the reader reads with its own permission (COP-04).
  assert.ok(JSON.stringify(described).length < 2_000);
  assert.ok(!JSON.stringify(described).includes("<html"));
});
