import assert from "node:assert/strict";
import { test } from "node:test";
import { COVER_CROP, coverServiceRoutes, coverUnits, routes } from "./api.ts";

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
