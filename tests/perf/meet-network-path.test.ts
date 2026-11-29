import assert from "node:assert/strict";
import { test } from "node:test";
import { candidatesFor, permittedProtocol, selectedOffer } from "./meet-network-path.ts";

test("private capacity receipts accept only a connected browser's offered native transport and keep the UDP proof separate", () => {
  const address = "192.0.2.24";
  const offered = [{ type: "host", address, port: 44000, protocol: "udp" }, { type: "host", address, port: 44001, protocol: "tcp" }];
  const selected = { candidateType: "host", protocol: "tcp", address, port: 44001 };
  assert.equal(candidatesFor(offered, "service"), offered);
  assert.equal(candidatesFor(offered, "strict-udp"), offered);
  assert.deepEqual(candidatesFor(offered, "udp-only"), [offered[0]]);
  assert.throws(() => candidatesFor([offered[1]], "udp-only"), /no UDP candidate/);
  assert.equal(permittedProtocol("strict-udp", "tcp"), false);
  assert.equal(permittedProtocol("udp-only", "tcp"), false);
  assert.equal(permittedProtocol("service", "tcp"), true);
  assert.equal(permittedProtocol("service", "tls"), false);
  assert.equal(selectedOffer(offered, selected, address), true);
  for (const substitute of [undefined, { ...selected, port: 44000 }, { ...selected, address: "192.0.2.25" },
    { ...selected, candidateType: "relay" }, { ...selected, protocol: "udp" }]) {
    assert.equal(selectedOffer(offered, substitute, address), false);
  }
});
