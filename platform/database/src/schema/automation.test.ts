import assert from "node:assert/strict";
import { test } from "node:test";
import { connectorRow } from "./automation.ts";

test("an MCP connector stored before agent discovery retains its audience and has no mention places", () => {
  const audience = { everyone: false, people: ["ada"], groups: ["sales"] };
  const body = { address: "https://sales.example/mcp", audience, signIn: { kind: "none" }, operations: [],
    data: { kinds: ["*"], private: false }, enabled: true, createdAt: 1, changedAt: 1, changedBy: "admin" };
  const connector = connectorRow({ id: "sales", name: "Sales", workspace_id: "default", version: "3", body: JSON.stringify(body) });
  assert.deepEqual(connector, { ...body, id: "sales", name: "Sales", workspace: "default", version: 3,
    kind: "mcp", audience: { ...audience, places: [] } });
});
