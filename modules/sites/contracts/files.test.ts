import assert from "node:assert/strict";
import { test } from "node:test";
import { siteFileType } from "./index.ts";

test("a static file's media type comes from the extension of its final path segment", () => {
  for (const path of ["html", "css", "assets/html", "archive.css/html", "files/notes.unknown", "files/item.constructor"]) {
    assert.equal(siteFileType(path), "application/octet-stream", path);
  }
  assert.equal(siteFileType("index.html"), "text/html; charset=utf-8");
  assert.equal(siteFileType("pages/about.HTM"), "text/html; charset=utf-8");
  assert.equal(siteFileType("assets/theme.css"), "text/css; charset=utf-8");
});
