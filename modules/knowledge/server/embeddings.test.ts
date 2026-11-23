import assert from "node:assert/strict";
import { test } from "node:test";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { passageVectors } from "./embeddings.ts";

test("persist only complete and finite vectors in a common space", async () => {
  const source = { connection: "private", model: "embedding" };
  const context: ExecutionContext = { workspace: "acme", actor: SYSTEM_ACTOR, scopes: ["read"], requestId: "r", channel: "automation" };
  const from = (embeddings: number[][]) => passageVectors({ embed: async () => ({ source, embeddings, usage: {} }) }, ["one", "two"], context);
  assert.deepEqual(await from([[1, 0], [0, 2]]), [{ ...source, values: [1, 0] }, { ...source, values: [0, 2] }]);
  const sparse = new Array<number>(2);
  sparse[0] = 1;
  for (const rows of [[[1]], [[1], [1, 2]], [[0], [1]], [[NaN], [1]], [[1], [Infinity]], [sparse, [1, 2]]]) {
    assert.deepEqual(await from(rows), []);
  }
});
