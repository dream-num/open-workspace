import assert from "node:assert/strict";
import { test } from "node:test";
import { chatSettingsOf } from "./settings.ts";

test("Chat defaults to built-in storage, switches to Matrix when configured, and respects explicit modes", async () => {
  const values = new Map<string, string>([["chat.matrix.jwtIssuer", "local-issuer"], ["chat.matrix.jwtAudience", "local-audience"]]);
  const reads: string[] = [];
  let secret: string | undefined;
  const settings = chatSettingsOf({
    async value<T>(key: string) { reads.push(key); return values.get(key) as T | undefined; },
    async secret(key) { reads.push(key); return secret; },
  });
  // Default ("auto") with no Matrix URL uses built-in Chat out of the box.
  assert.equal(await settings.backend("org"), "builtin");
  assert.equal(await settings.configured("org"), true);
  assert.equal(await settings.matrix("org"), undefined);

  // Setting Matrix URL selects Matrix; until jwtKey is also set, Matrix is incomplete.
  values.set("chat.matrix.url", "http://chat.test/");
  assert.equal(await settings.backend("org"), "matrix");
  assert.equal(await settings.configured("org"), false);
  secret = "test-key";
  reads.length = 0;
  assert.equal(await settings.configured("org"), true);
  assert.deepEqual(reads, ["chat.provider", "chat.matrix.url", "chat.matrix.url", "chat.matrix.jwtKey"]);
  assert.deepEqual(await settings.matrix("org"), { url: "http://chat.test", jwtKey: "test-key", issuer: "local-issuer", audience: "local-audience" });
  secret = undefined;
  assert.equal(await settings.configured("org"), false);
  assert.equal(await settings.matrix("org"), undefined);

  // Explicit "builtin" overrides Matrix settings; explicit "none" disables Chat (AT-20).
  secret = "test-key";
  values.set("chat.provider", "builtin");
  assert.equal(await settings.backend("org"), "builtin");
  assert.equal(await settings.configured("org"), true);
  assert.equal(await settings.matrix("org"), undefined);
  values.set("chat.provider", "none");
  assert.equal(await settings.backend("org"), "none");
  assert.equal(await settings.configured("org"), false);
  assert.equal(await settings.matrix("org"), undefined);
  values.set("chat.provider", "matrix");
  values.delete("chat.matrix.url");
  assert.equal(await settings.backend("org"), "matrix");
  assert.equal(await settings.configured("org"), false);
});
