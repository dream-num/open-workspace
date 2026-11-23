import assert from "node:assert/strict";
import { test } from "node:test";
import { chatSettingsOf } from "./settings.ts";

test("Chat checks the live URL and key for availability and reads issuer and audience for Matrix login", async () => {
  const values = new Map<string, string>([["chat.matrix.jwtIssuer", "local-issuer"], ["chat.matrix.jwtAudience", "local-audience"]]);
  const reads: string[] = [];
  let secret: string | undefined;
  const settings = chatSettingsOf({
    async value<T>(key: string) { reads.push(key); return values.get(key) as T | undefined; },
    async secret(key) { reads.push(key); return secret; },
  });
  assert.equal(await settings.configured("org"), false);
  values.set("chat.matrix.url", "http://chat.test/");
  assert.equal(await settings.configured("org"), false);
  secret = "test-key";
  reads.length = 0;
  assert.equal(await settings.configured("org"), true);
  assert.deepEqual(reads, ["chat.matrix.url", "chat.matrix.jwtKey"]);
  assert.deepEqual(await settings.matrix("org"), { url: "http://chat.test", jwtKey: "test-key", issuer: "local-issuer", audience: "local-audience" });
  secret = undefined;
  assert.equal(await settings.configured("org"), false);
  assert.equal(await settings.matrix("org"), undefined);
});
