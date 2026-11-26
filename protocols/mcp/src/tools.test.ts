import assert from "node:assert/strict";
import { test } from "node:test";
import type { CatalogEntry } from "@open-workspace/core/capability";
import { teamDriveOperations } from "@open-workspace/core/team-drives";
import { Picture } from "@open-workspace/server-core/capabilities";
import { annotationsOf, BadCursor, contentOf, pageOf, toolsOf, type OfferedTool } from "./tools.ts";

const entry = (id: string, overrides: Partial<CatalogEntry> = {}): CatalogEntry => ({
  acts: [{ act: "read", resource: "test.fixture" }], id, version: 1, module: id.split(".")[0], kind: "query", description: `About ${id}.`, input: { type: "object" }, output: {},
  channels: ["http", "mcp"], requires: { scopes: ["read"] }, effect: "none", execution: "inline", idempotent: true, openWorld: false,
  availability: { state: "ready" }, ...overrides,
});

test("a tool is offered only for a capability that is served over MCP and can run now", () => {
  const tools = toolsOf([
    entry("drive.file.list", { acts: [{ act: "reach", resource: "drive.file" }] }),
    entry("office.page.render", { availability: { state: "not_configured", reason: "Run pnpm build:render." } }),
    entry("admin.setting.write", { channels: ["http"] }),
  ]);
  assert.deepEqual(tools, [{
    name: "drive_file_list", id: "drive.file.list", description: "About drive.file.list.", inputSchema: { type: "object" },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: { "open-workspace/acts": [{ act: "reach", resource: "drive.file" }] },
  }]);
});

test("every tool is annotated from its capability's effect, idempotency and reach (AGF-002)", () => {
  const hints = (overrides: Partial<CatalogEntry>) => annotationsOf(entry("notes.note.do", overrides));
  // A read changes nothing; asking twice is asking once.
  assert.deepEqual(hints({}), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(hints({ kind: "command", effect: "write", idempotent: false }), { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  assert.deepEqual(hints({ kind: "command", effect: "destructive", idempotent: true }), { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  // What reaches beyond the workspace says so, whether it reads there or changes something there.
  assert.deepEqual(hints({ openWorld: true }), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.deepEqual(hints({ kind: "command", effect: "external", idempotent: false, openWorld: undefined }), { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
  // A capability that does not say is taken to reach outside, as MCP's own default has it.
  assert.equal(hints({ openWorld: undefined }).openWorldHint, true);
});

test("an output becomes text, JSON or an image", () => {
  assert.deepEqual(contentOf("# Title"), [{ type: "text", text: "# Title" }]);
  assert.deepEqual(contentOf([{ id: "a" }]), [{ type: "text", text: '[{"id":"a"}]' }]);
  assert.deepEqual(contentOf(new Picture(new Uint8Array([137, 80]), "image/png")), [{ type: "image", data: "iVA=", mimeType: "image/png" }]);
});

test("the tools come in pages, in the order of their names, and a page after the list changed misses nothing that stayed (AT-38)", () => {
  const many = toolsOf(Array.from({ length: 120 }, (_, index) => entry(`drive.file${String(index).padStart(3, "0")}.list`)).reverse());
  const names = (tools: OfferedTool[]) => tools.map((tool) => tool.name);
  const all: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = pageOf(many, cursor);
    all.push(...names(page.tools));
    cursor = page.nextCursor;
    pages++;
  } while (cursor);
  assert.equal(pages, 3);
  assert.deepEqual(all, names(many).sort());
  // Between two pages a tool is taken away and another one comes: the next page starts after the last one listed.
  const first = pageOf(many);
  const changed = [...many.filter((tool) => tool.name !== "drive_file051_list"), ...toolsOf([entry("drive.file000a.list"), entry("drive.file049x.list")])];
  const second = pageOf(changed, first.nextCursor);
  assert.deepEqual(names(second.tools).slice(0, 3), ["drive_file049x_list", "drive_file050_list", "drive_file052_list"]);
  assert.ok(!names(second.tools).includes("drive_file000a_list"), "what came before the cursor is for a fresh listing");
  assert.throws(() => pageOf(many, "not-a-cursor"), BadCursor);
});

test("published team Drive tools use object inputs without top-level combinators", () => {
  const tools = toolsOf(Object.values(teamDriveOperations).map(({ id, input }) => entry(id, { input })));
  for (const { name, inputSchema } of tools) {
    assert.equal(inputSchema.type, "object", name);
    for (const keyword of ["oneOf", "anyOf", "allOf"]) {
      assert.ok(!Object.hasOwn(inputSchema, keyword), `${name} exposes a top-level ${keyword}`);
    }
  }
});
