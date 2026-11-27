import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryCluster } from "./cluster/repository.ts";
import { allowedSocketAddress, guardOutsideSocket } from "./kept-connections.ts";
import { keptConnectionsContract } from "./kept-connections.testing.ts";

keptConnectionsContract("memory", async () => memoryCluster(Date.now));

test("an outside socket reaches the hosts its connector names alone", () => {
  assert.ok(allowedSocketAddress("wss://gateway.discord.gg/?v=10", ["discord.gg"]));
  assert.ok(allowedSocketAddress("wss://discord.gg", ["discord.gg"]));
  for (const url of ["ws://gateway.discord.gg", "wss://discord.gg.example.test", "wss://evildiscord.gg", "wss://user:pass@gateway.discord.gg", "not a url"]) {
    assert.equal(allowedSocketAddress(url, ["discord.gg"]), false, url);
  }
  let opened = 0;
  const open = guardOutsideSocket(() => { opened++; return { send() {}, close() {} }; });
  const on = { open() {}, message() {}, close() {} };
  assert.throws(() => open("wss://example.test", on, ["discord.gg"]), /hosts its connector names/);
  open("wss://gateway.discord.gg", on, ["discord.gg"]);
  assert.equal(opened, 1);
});
