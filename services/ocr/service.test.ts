import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { serveOcr } from "./server.ts";

test("the loopback service checks the requested model and page list before invoking the engine", async t => {
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const server = serveOcr(["small"], async (tier, bytes, format, pages, count) => {
    assert.equal(tier, "small");
    assert.equal(bytes.toString(), "sample");
    assert.equal(format, "pdf");
    assert.deepEqual(pages, [2]);
    assert.equal(count, 3);
    entered.resolve();
    await release.promise;
    return [{ page: 2, text: "invoice" }];
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { release.resolve(); server.close(); });
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/ocr/";
  const headers = { "x-workspace-ocr": "1", "content-type": "application/pdf", "x-ocr-pages": "2", "x-ocr-page-count": "3" };
  const request = { method: "POST", headers, body: "sample", signal: AbortSignal.timeout(5000) };
  assert.equal((await fetch(url + "small")).status, 403);
  assert.equal((await fetch(url + "small", { headers: { ...headers, origin: "https://example.org" } })).status, 403);
  assert.equal((await fetch(url + "medium", { headers })).status, 404);
  assert.deepEqual(await (await fetch(url + "small", { headers })).json(), { tier: "small" });
  for (const pages of ["1,1", "2,1", "0", "4", "a"]) {
    assert.equal((await fetch(url + "small", { ...request, headers: { ...headers, "x-ocr-pages": pages } })).status, 400);
  }
  const pending = fetch(url + "small", request);
  await Promise.race([entered.promise, pending.then(() => assert.fail("expected the recognizer to block"))]);
  assert.equal((await fetch(url + "small", request)).status, 429);
  release.resolve();
  assert.deepEqual(await (await pending).json(), { tier: "small", pages: [{ page: 2, text: "invoice" }] });
});
