import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rebindSnapshotUnitId } from "./snapshot-unit.ts";

describe("client rebindSnapshotUnitId", () => {
  it("rebinds imported chart and drawing resources to preview unitId", () => {
    const oldId = "imported-unit-1";
    const previewId = "preview:file-1";
    const snapshot = {
      id: oldId,
      resources: [
        { name: "SHEET_DRAWING_PLUGIN", data: JSON.stringify({ s1: { data: { d1: { unitId: oldId, drawingId: "d1" } } } }) },
        { name: "SHEET_CHART_PLUGIN", data: JSON.stringify({ s1: [{ id: "d1", rangeInfo: { rangeInfo: { unitId: oldId } } }] }) },
      ],
    };
    const rebound = rebindSnapshotUnitId(snapshot, previewId);
    assert.equal(rebound.id, previewId);
    assert.equal(JSON.parse(rebound.resources[0].data).s1.data.d1.unitId, previewId);
    assert.equal(JSON.parse(rebound.resources[1].data).s1[0].rangeInfo.rangeInfo.unitId, previewId);
  });
});
