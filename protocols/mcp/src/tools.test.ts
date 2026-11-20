import assert from "node:assert/strict";
import { test } from "node:test";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { Picture } from "@open-workspace/server-core/capabilities";
import { contentOf, toolsOf } from "./tools.ts";

const entry = (id: string, overrides: Partial<CatalogEntry> = {}): CatalogEntry => ({
  id, version: 1, module: id.split(".")[0], kind: "query", description: `About ${id}.`, input: { type: "object" }, output: {},
  channels: ["http", "mcp"], requires: { scopes: ["read"] }, effect: "none", execution: "inline", idempotent: true,
  availability: { state: "ready" }, ...overrides,
});

test("a tool is offered only for a capability that is served over MCP and can run now", () => {
  const tools = toolsOf([
    entry("drive.file.list"),
    entry("office.page.render", { availability: { state: "not_configured", reason: "Run pnpm build:render." } }),
    entry("admin.setting.write", { channels: ["http"] }),
  ]);
  assert.deepEqual(tools, [{ name: "drive_file_list", id: "drive.file.list", description: "About drive.file.list.", inputSchema: { type: "object" } }]);
});

test("an output becomes text, JSON or an image", () => {
  assert.deepEqual(contentOf("# Title"), [{ type: "text", text: "# Title" }]);
  assert.deepEqual(contentOf([{ id: "a" }]), [{ type: "text", text: '[{"id":"a"}]' }]);
  assert.deepEqual(contentOf(new Picture(new Uint8Array([137, 80]), "image/png")), [{ type: "image", data: "iVA=", mimeType: "image/png" }]);
});
