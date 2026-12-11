import assert from "node:assert/strict";
import { test } from "node:test";
import { beginsAsSvg } from "./thumbnails.ts";

test("an SVG is told by how it begins, after a declaration, a document type and comments", () => {
  for (const text of ['<svg xmlns="x">', "<SVG>", '\n<?xml version="1.0"?>\n<!-- made by > hand --><!DOCTYPE svg PUBLIC "a" "b">\n<!----> <svg\twidth="1">', "\ufeff<svg >"]) assert.equal(beginsAsSvg(text), true, text);
  for (const text of ["", "<svgs>", "<html><svg>", "<!-- <svg>", '<?xml version="1.0"?><html>', "<svg", "PNG"]) assert.equal(beginsAsSvg(text), false, text);
});

test("the time it takes to tell grows with the length of the text alone", () => {
  for (const piece of ["<!---->", "<!-- -->\n", "<?xml?>", "<!doctype svg>", "<!--", "  \n"]) {
    const from = performance.now();
    assert.equal(beginsAsSvg(piece.repeat(1024)), false);
    assert.ok(performance.now() - from < 250, piece);
  }
});
