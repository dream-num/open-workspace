import assert from "node:assert/strict";
import { test } from "node:test";
import { UNIVER_LICENSE } from "@open-workspace/core/license";
import { serveCovers } from "./server.ts";

test("reports a missing render page independently of the workspace", async (context) => {
  const service = serveCovers({ pageRoot: "/nonexistent/workspace-render-page" });
  context.after(() => service.close());
  const ready = await service.inject("/health/ready");
  assert.equal(ready.statusCode, 503);
  assert.deepEqual(ready.json(), { ready: false, reason: "page" });
});

test("renders a saved spreadsheet with the separate Chromium service", {
  skip: !process.env.WORKSPACE_RENDER_PAGE,
}, async (context) => {
  const service = serveCovers({ pageRoot: process.env.WORKSPACE_RENDER_PAGE!, license: UNIVER_LICENSE });
  context.after(() => service.close());
  assert.deepEqual((await service.inject("/health/ready")).json(), { ready: true });
  const sheet = { id: "sheet-one", name: "Budget", rowCount: 50, columnCount: 20, cellData: { 0: { 0: { v: "Travel", t: 1 } } } };
  const image = await service.inject({ method: "POST", url: "/cover/sheet", payload: {
    id: "book", name: "Budget", locale: "enUS", appVersion: "1.5.2", styles: {}, resources: [],
    sheetOrder: [sheet.id], sheets: { [sheet.id]: sheet },
  } });
  assert.equal(image.statusCode, 200, image.statusCode === 200 ? undefined : image.body);
  assert.equal(image.headers["content-type"], "image/png");
  assert.deepEqual([...image.rawPayload.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.ok(image.rawPayload.readUInt32BE(16) >= 640 && image.rawPayload.readUInt32BE(20) >= 480);
});
