import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createSocket } from "node:dgram";
import type { AddressInfo } from "node:net";
import { createServer } from "node:net";
import { test } from "node:test";
import { checkIceServers, iceServersFor, parseIceUrl, turnCredential } from "./turn.ts";

/*
 * TURN and STUN (R4; RTC-033, RAT-16 as far as it goes without a TURN server across networks): credentials by the
 * TURN REST API that coturn checks, the servers handed to each person, and the checks of a deployment against a
 * STUN responder and a TCP listener standing in for the real servers.
 */

test("a TURN credential names when it expires and who it is for, signed as coturn's static-auth-secret checks it", () => {
  const { username, credential } = turnCredential("turn-secret", "ada", 1_700_000_000_000);
  assert.equal(username, "1700000000:ada");
  assert.equal(credential, createHmac("sha1", "turn-secret").update("1700000000:ada").digest("base64"));
  const servers = iceServersFor(["stun:stun.example.com:3478", "turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp"], "turn-secret", "ada", 1_700_000_000_000);
  assert.deepEqual(servers[0], { urls: ["stun:stun.example.com:3478"] }, "STUN needs no credential");
  assert.deepEqual(servers[1].urls, ["turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp"]);
  assert.equal(servers[1].username, username);
  assert.deepEqual(iceServersFor([], "turn-secret", "ada", 1), []);
});

test("STUN and TURN addresses are read with their defaults", () => {
  assert.deepEqual(parseIceUrl("turn:turn.example.com"), { scheme: "turn", host: "turn.example.com", port: 3478, transport: "udp" });
  assert.deepEqual(parseIceUrl("turns:turn.example.com:443?transport=tcp"), { scheme: "turns", host: "turn.example.com", port: 443, transport: "tcp" });
  assert.deepEqual(parseIceUrl("turn:[::1]:3478?transport=tcp"), { scheme: "turn", host: "::1", port: 3478, transport: "tcp" });
  assert.equal(parseIceUrl("http://turn.example.com"), undefined);
});

test("the deployment's check says which servers answer over UDP and TCP, and which do not", async () => {
  // A STUN responder: answers a binding request with a success that carries its transaction id.
  const stun = createSocket("udp4");
  stun.on("message", (message, from) => {
    const answer = Buffer.concat([Buffer.from([0x01, 0x01, 0x00, 0x00]), message.subarray(4, 20)]);
    stun.send(answer, from.port, from.address);
  });
  await new Promise<void>((resolve) => stun.bind(0, "127.0.0.1", resolve));
  const tcp = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => tcp.listen(0, "127.0.0.1", resolve));
  const closed = createSocket("udp4");
  await new Promise<void>((resolve) => closed.bind(0, "127.0.0.1", resolve));
  const silent = (closed.address() as AddressInfo).port;
  closed.close();
  try {
    const results = await checkIceServers([
      `stun:127.0.0.1:${(stun.address() as AddressInfo).port}`,
      `turn:127.0.0.1:${(tcp.address() as AddressInfo).port}?transport=tcp`,
      `turn:127.0.0.1:${silent}?transport=udp`,
      "nonsense",
    ], 500);
    assert.deepEqual(results.map((result) => result.state), ["ok", "ok", "failed", "failed"]);
    assert.match(results[2].message, /No answer/);
  } finally {
    stun.close();
    tcp.close();
  }
});
