import assert from "node:assert/strict";
import { test } from "node:test";
import {
  extractWorkspaceLinks,
  getResourceLinkDeclarations,
  parseResourceLink,
  registerResourceLinks,
  resetResourceLinks,
} from "./resource-links.ts";

test("client resource-links registry recognizes module declarations without Chat parsing routes", () => {
  resetResourceLinks();
  const dispose = registerResourceLinks({
    module: "widget",
    patterns: ["#/widgets/:id", "#/widgets/:id?heading=:heading"],
    types: ["widget.item"],
  });
  try {
    assert.equal(getResourceLinkDeclarations().length, 1);
    const matched = parseResourceLink("https://ws.example.com/#/widgets/w-7?heading=summary", "https://ws.example.com");
    assert.deepEqual(matched, {
      url: "https://ws.example.com/#/widgets/w-7?heading=summary",
      module: "widget",
      ref: { workspace: "", type: "widget.item", id: "w-7" },
      target: { heading: "summary" },
    });

    const extracted = extractWorkspaceLinks(
      "Check https://ws.example.com/#/widgets/w-7 and https://external.example.org/x",
      { publicOrigin: "https://ws.example.com" },
    );
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0]!.ref.id, "w-7");
  } finally {
    dispose();
  }
  assert.equal(getResourceLinkDeclarations().length, 0);
});
