import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DATA_EXPORT_DEFAULT_RETENTION_DAYS, DATA_EXPORT_ID, dataExportCapabilities, dataExportEvents, dataExportRoutes,
  sanitizeExportPathSegment,
} from "./data-export.ts";

test("data export contracts define flat capability schemas, routes and events", () => {
  assert.equal(DATA_EXPORT_DEFAULT_RETENTION_DAYS, 30);
  assert.equal(dataExportRoutes.download("exp-1"), "/workspace-api/admin/exports/exp-1/archive");
  assert.equal(dataExportRoutes.personalDownload("exp-1"), "/workspace-api/takeout/exp-1/archive");
  assert.ok(DATA_EXPORT_ID.test("exp_123-abc"));
  assert.equal(DATA_EXPORT_ID.test("../etc/passwd"), false);

  for (const definition of Object.values(dataExportCapabilities)) {
    for (const forbidden of ["oneOf", "anyOf", "allOf"]) {
      assert.equal(Object.hasOwn(definition.input, forbidden), false, `${definition.id} must not use top-level ${forbidden}`);
    }
    const isPersonal = definition.id.startsWith("admin.export.personal.");
    assert.equal("administrative" in definition && definition.administrative === true, !isPersonal, definition.id);
  }

  assert.deepEqual(Object.values(dataExportEvents).map((entry) => entry.type), [
    "admin.export.requested",
    "admin.export.completed",
    "admin.export.failed",
    "admin.export.downloaded",
    "admin.export.deleted",
    "admin.export.expired",
  ]);
});

test("sanitizeExportPathSegment strips traversal and unsafe characters", () => {
  assert.equal(sanitizeExportPathSegment("../secret/file:name?.txt"), "__secret_file_name_.txt");
  assert.equal(sanitizeExportPathSegment("..."), "_");
  assert.equal(sanitizeExportPathSegment("   ", "fallback"), "fallback");
  assert.equal(sanitizeExportPathSegment("Budget 2026.xlsx"), "Budget 2026.xlsx");
});
