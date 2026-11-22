import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCoversService } from "./server.ts";

/* What the covers service answers before it draws anything: its health, its token, and what it refuses. */

test("the service says it cannot draw without its render page, asks for its token and refuses what is no snapshot", async (context) => {
  const empty = mkdtempSync(join(tmpdir(), "covers-"));
  const service = createCoversService({ renderPage: empty, token: "secret-token" });
  await new Promise<void>((resolve) => service.server.listen(0, "127.0.0.1", resolve));
  context.after(async () => { await service.close(); rmSync(empty, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(service.server.address() as AddressInfo).port}`;

  assert.deepEqual(await (await fetch(`${base}/health`)).json(), { ready: false, reason: "page" });
  assert.equal((await fetch(`${base}/covers/sheet`, { method: "POST", body: "{}" })).status, 401);
  const authorized = { authorization: "Bearer secret-token", "content-type": "application/json" };
  assert.equal((await fetch(`${base}/covers/pdf`, { method: "POST", headers: authorized, body: "{}" })).status, 422);
  assert.equal((await fetch(`${base}/covers/sheet`, { method: "POST", headers: authorized, body: "not json" })).status, 422);
  assert.equal((await fetch(`${base}/elsewhere`, { headers: authorized })).status, 404);
});
