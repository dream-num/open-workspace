import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogRefresh } from "./catalog.ts";

test("the catalog coalesces invalidations and discards responses superseded by a newer read", async () => {
  const requests: { resolve: (name: string) => void; reject: (error: Error) => void }[] = [];
  const shown: string[] = [];
  const failed: unknown[] = [];
  const catalog = catalogRefresh(() => new Promise<string>((resolve, reject) => { requests.push({ resolve, reject }); }),
    (entry) => shown.push(entry), (error) => failed.push(error));

  catalog.reload();
  catalog.reload();
  catalog.reload();
  assert.equal(requests.length, 1);
  requests[0].reject(new Error("Earlier request failed"));
  await Promise.resolve();
  assert.equal(requests.length, 2);
  assert.deepEqual(failed, []);

  catalog.reload();
  requests[1].resolve("Earlier catalog");
  await Promise.resolve();
  assert.equal(requests.length, 3);
  assert.deepEqual(shown, []);
  requests[2].resolve("Current catalog");
  await Promise.resolve();
  assert.deepEqual(shown, ["Current catalog"]);

  catalog.reload();
  catalog.reload();
  catalog.stop();
  requests[3].resolve("Catalog of the old workspace");
  await Promise.resolve();
  assert.deepEqual(shown, ["Current catalog"]);
  assert.equal(requests.length, 4);
});
