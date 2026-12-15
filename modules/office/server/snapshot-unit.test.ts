import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rebindSnapshotUnitId } from "./snapshot-unit.ts";

describe("rebindSnapshotUnitId", () => {
  it("rebinds drawing, chart, pivot and legacy drawing resources from imported unitId to file id", () => {
    const oldId = "v1c12vsmaI52scl4cKK";
    const fileId = "file-abc-123";
    const snapshot = {
      id: oldId,
      name: "Sales",
      resources: [
        {
          name: "SHEET_DRAWING_PLUGIN",
          data: JSON.stringify({
            sheet1: {
              order: ["chart1"],
              data: { chart1: { unitId: oldId, subUnitId: "sheet1", drawingId: "chart1", drawingType: 2 } },
            },
          }),
        },
        {
          name: "SHEET_CHART_PLUGIN",
          data: JSON.stringify({
            sheet1: [
              {
                id: "chart1",
                rangeInfo: { rangeInfo: { unitId: oldId, subUnitId: "sheet1", ranges: [] } },
                header: { titles: { values: [{ source: { unitId: oldId, subUnitId: "sheet1" } }] } },
              },
              {
                id: "external-ref",
                rangeInfo: { rangeInfo: { unitId: "other-workbook", subUnitId: "sheet1", ranges: [] } },
              },
            ],
          }),
        },
        {
          name: "SHEET_PIVOT_TABLE_PLUGIN",
          data: JSON.stringify({
            dataFieldManagerConfig: { [oldId]: { collections: {}, dataFields: {} } },
            pivotCacheConfigs: { [oldId]: {} },
          }),
        },
        {
          name: "XLSX_RAW_LEGACY_DRAWING_RESOURCE",
          data: JSON.stringify({ units: { [oldId]: { sheets: {} } } }),
        },
        { name: "SHEET_NOTE_PLUGIN", data: "" },
      ],
    };

    const result = rebindSnapshotUnitId(snapshot, fileId);
    assert.notEqual(result, snapshot);
    assert.equal(result.id, fileId);

    const drawing = JSON.parse(result.resources[0].data);
    assert.equal(drawing.sheet1.data.chart1.unitId, fileId);

    const chart = JSON.parse(result.resources[1].data);
    assert.equal(chart.sheet1[0].rangeInfo.rangeInfo.unitId, fileId);
    assert.equal(chart.sheet1[0].header.titles.values[0].source.unitId, fileId);
    // External workbook references must remain intact.
    assert.equal(chart.sheet1[1].rangeInfo.rangeInfo.unitId, "other-workbook");

    const pivot = JSON.parse(result.resources[2].data);
    assert.ok(fileId in pivot.dataFieldManagerConfig);
    assert.ok(!(oldId in pivot.dataFieldManagerConfig));
    assert.ok(fileId in pivot.pivotCacheConfigs);

    const legacy = JSON.parse(result.resources[3].data);
    assert.ok(fileId in legacy.units);
    assert.ok(!(oldId in legacy.units));
    assert.equal(result.resources[4], snapshot.resources[4]);
  });

  it("recovers stale drawing unitId even when top-level snapshot.id already matches targetUnitId", () => {
    const staleId = "old-import-unit";
    const fileId = "file-already-renamed";
    const snapshot = {
      id: fileId,
      resources: [
        {
          name: "SHEET_DRAWING_PLUGIN",
          data: JSON.stringify({ s1: { data: { c1: { unitId: staleId, subUnitId: "s1", drawingId: "c1" } } } }),
        },
        {
          name: "SHEET_CHART_PLUGIN",
          data: JSON.stringify({ s1: [{ id: "c1", rangeInfo: { unitId: staleId, subUnitId: "s1" } }] }),
        },
      ],
    };

    const result = rebindSnapshotUnitId(snapshot, fileId);
    assert.notEqual(result, snapshot);
    assert.equal(JSON.parse(result.resources[0].data).s1.data.c1.unitId, fileId);
    assert.equal(JSON.parse(result.resources[1].data).s1[0].rangeInfo.unitId, fileId);
  });

  it("returns the exact same reference when the snapshot is already bound to targetUnitId", () => {
    const fileId = "file-clean";
    const snapshot = {
      id: fileId,
      resources: [
        {
          name: "SHEET_DRAWING_PLUGIN",
          data: JSON.stringify({ s1: { data: { c1: { unitId: fileId, subUnitId: "s1", drawingId: "c1" } } } }),
        },
        {
          name: "SHEET_CHART_PLUGIN",
          data: JSON.stringify({ s1: [{ id: "c1", rangeInfo: { unitId: fileId, subUnitId: "s1" } }] }),
        },
      ],
    };

    assert.equal(rebindSnapshotUnitId(snapshot, fileId), snapshot);
  });
});
