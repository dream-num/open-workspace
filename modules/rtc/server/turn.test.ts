import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { initializeLanHttps } from "@open-workspace/server-core/tls/lan";
import { decodeStun, encodeStun, probeIceServer, stunIntegrityHolds, stunKey, xorAddress } from "./probe.ts";
import { iceServersFor, iceUrlSafetyProblem, isBlockedRelayIp, parseIceUrl, summarizeIceUrls, turnCredential } from "./turn.ts";
import { turnStandIn } from "./turn.testing.ts";

/*
 * TURN credentials and the probe of STUN and TURN servers (R4; RTC-033, RTC-050, RAT-16), against the stand-in TURN
 * server of turn.testing.ts. No real TURN server, coturn or otherwise, is run here: what the stand-in checks is the
 * REST scheme as draft-uberti-behave-turn-rest-00 and coturn's use-auth-secret define it.
 */

const SECRET = "synthetic-turn-secret-used-only-in-tests";

test("addresses are read as RFC 7064 and RFC 7065 write them, and nothing else is", () => {
  assert.deepEqual(parseIceUrl("turn:turn.example.com:3478?transport=tcp"), { url: "turn:turn.example.com:3478?transport=tcp", scheme: "turn", host: "turn.example.com", port: 3478, transport: "tcp", relay: true });
  assert.deepEqual(parseIceUrl("turns:turn.example.com")?.port, 5349);
  assert.equal(parseIceUrl("turns:turn.example.com")?.transport, "tls");
  assert.equal(parseIceUrl("stun:[2001:db8::1]:3478")?.host, "2001:db8::1");
  assert.equal(parseIceUrl("stun:stun.example.com")?.transport, "udp");
  for (const wrong of ["http://turn.example.com", "turn:", "stun:stun.example.com?transport=tcp", "turns:turn.example.com?transport=udp", "turn:example.com:99999", "turn:a b"]) {
    assert.equal(parseIceUrl(wrong), undefined, wrong);
  }
});

test("a device's credential follows the TURN REST scheme, expires, and names the endpoint, not the person (RAT-16)", () => {
  const now = Date.UTC(2026, 10, 25, 12);
  const servers = iceServersFor(["stun:stun.example.com:3478", "turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp", "nonsense"], SECRET, "endpoint-1", now, 600);
  assert.equal(servers.length, 2);
  assert.deepEqual(servers[0], { urls: ["stun:stun.example.com:3478"] });
  assert.deepEqual(servers[1].urls, ["turn:turn.example.com:3478?transport=udp", "turns:turn.example.com:443?transport=tcp"]);
  assert.equal(servers[1].username, `${now / 1000 + 600}:endpoint-1`);
  assert.equal(servers[1].credential, createHmac("sha1", SECRET).update(servers[1].username!).digest("base64"));
  assert.deepEqual(turnCredential(SECRET, "endpoint-1", now / 1000 + 600), { username: servers[1].username, credential: servers[1].credential });
  // Without the secret a TURN server is of no use to a device, and is not given.
  assert.deepEqual(iceServersFor(["turn:turn.example.com"], undefined, "endpoint-1", now, 600), []);
});

test("STUN messages carry their integrity, and an XOR address reads back", () => {
  const transaction = Buffer.alloc(12, 7), key = stunKey("user", "realm", "password");
  const message = encodeStun(0x0003, transaction, [[0x0006, Buffer.from("user")], [0x0019, Buffer.from([17, 0, 0, 0])]], key);
  assert.equal(stunIntegrityHolds(message, key), true);
  assert.equal(stunIntegrityHolds(message, stunKey("user", "realm", "other")), false);
  const tampered = Buffer.from(message);
  tampered[25] ^= 1;
  assert.equal(stunIntegrityHolds(tampered, key), false);
  assert.deepEqual(decodeStun(message)?.attributes.get(0x0006)?.toString(), "user");
  assert.equal(decodeStun(Buffer.from("not stun at all, not at all")), undefined);
  assert.equal(xorAddress(Buffer.from([0, 1, 0x11 ^ 0x21, 0x22 ^ 0x12, 127 ^ 0x21, 0 ^ 0x12, 0 ^ 0xa4, 1 ^ 0x42]), transaction), "127.0.0.1:4386");
});

test("the probe says which way through a TURN server is open, and where the others stop (RAT-16)", async (t) => {
  const turn = await turnStandIn({ secret: SECRET });
  t.after(() => turn.close());
  const udp = await probeIceServer(`turn:127.0.0.1:${turn.udpPort}?transport=udp`, { secret: SECRET, timeoutMs: 1000, allowLoopback: true });
  assert.deepEqual([udp.ok, udp.transport, udp.relay], [true, "udp", true], udp.detail);
  assert.match(udp.detail, /relays over UDP with the workspace's credentials, from 127\.0\.0\.1:49152/);
  const tcp = await probeIceServer(`turn:127.0.0.1:${turn.tcpPort}?transport=tcp`, { secret: SECRET, timeoutMs: 1000, allowLoopback: true });
  assert.deepEqual([tcp.ok, tcp.transport], [true, "tcp"], tcp.detail);
  assert.equal(turn.allocations.length, 2);
  assert.deepEqual(turn.released, turn.allocations, "every allocation of a check is given back at once");
  assert.ok(turn.allocations.every((username) => username.endsWith(":deployment-check")));

  const stun = await probeIceServer(`stun:127.0.0.1:${turn.udpPort}`, { timeoutMs: 1000, allowLoopback: true });
  assert.equal(stun.ok, true, stun.detail);
  assert.match(stun.detail, /sees the workspace's server at 127\.0\.0\.1:\d+/);

  // Another secret than the TURN server's: located at the credentials, never the relay.
  const wrong = await probeIceServer(`turn:127.0.0.1:${turn.tcpPort}?transport=tcp`, { secret: "another-secret-entirely-another-one", timeoutMs: 1000, allowLoopback: true });
  assert.deepEqual([wrong.ok, wrong.step], [false, "credentials"]);
  assert.match(wrong.detail, /static-auth-secret/);
  const none = await probeIceServer(`turn:127.0.0.1:${turn.tcpPort}?transport=tcp`, { timeoutMs: 1000, allowLoopback: true });
  assert.deepEqual([none.ok, none.step], [false, "credentials"]);
  // A credential that expired is refused by the TURN server itself.
  const expired = await probeIceServer(`turn:127.0.0.1:${turn.tcpPort}?transport=tcp`, { secret: SECRET, now: Date.now() - 3_600_000, timeoutMs: 1000, allowLoopback: true });
  assert.deepEqual([expired.ok, expired.step], [false, "credentials"]);

  // Direct UDP is blocked: nothing answers, and the check says so of UDP alone.
  const silent = createSocket("udp4");
  await new Promise<void>((resolve) => silent.bind(0, "127.0.0.1", resolve));
  t.after(() => silent.close());
  const blocked = await probeIceServer(`turn:127.0.0.1:${silent.address().port}?transport=udp`, { secret: SECRET, timeoutMs: 600, allowLoopback: true });
  assert.deepEqual([blocked.ok, blocked.step], [false, "answer"]);
  assert.match(blocked.detail, /does not answer over UDP/);
  const closed = await probeIceServer("turn:127.0.0.1:1?transport=tcp", { secret: SECRET, timeoutMs: 600, allowLoopback: true });
  assert.deepEqual([closed.ok, closed.step], [false, "connect"]);
  const nowhere = await probeIceServer("turn:host.invalid?transport=tcp", { secret: SECRET, timeoutMs: 600, allowLoopback: true });
  assert.deepEqual([nowhere.ok, nowhere.step], [false, "address"]);

  // A TURN server that relays for anyone is a finding, not a success.
  const open = await turnStandIn({ secret: SECRET, open: true, udp: false });
  t.after(() => open.close());
  const anyone = await probeIceServer(`turn:127.0.0.1:${open.tcpPort}?transport=tcp`, { secret: SECRET, timeoutMs: 1000, allowLoopback: true });
  assert.deepEqual([anyone.ok, anyone.step], [false, "credentials"]);
  assert.equal(JSON.stringify([udp, tcp, stun, wrong, blocked]).includes(SECRET), false, "no secret in what a check says");
});

test("URL safety and SSRF checks reject metadata, IPv6 embedded encodings, multicast, and default loopback (TRN-003)", async () => {
  for (const blocked of [
    "turn:169.254.169.254:3478?transport=tcp",
    "turns:169.254.169.254:443?transport=tcp",
    "turn:[fe80::1]:3478?transport=tcp",
    "turn:[fd00:ec2::254]:3478?transport=tcp",
    "turn:[::ffff:a9fe:a9fe]:3478?transport=tcp",
    "turn:[0:0:0:0:0:ffff:169.254.169.254]:3478?transport=tcp",
    "turn:[64:ff9b::a9fe:a9fe]:3478?transport=tcp",
    "turn:[::169.254.169.254]:3478?transport=tcp",
    "turn:0.0.0.0:3478?transport=tcp",
    "turn:[::]:3478?transport=tcp",
    "turn:224.0.0.1:3478?transport=udp",
    "turn:[ff02::1]:3478?transport=udp",
    "turn:metadata.google.internal:3478?transport=tcp",
    "turn:100.100.100.200:3478?transport=tcp",
    "turn:127.0.0.1:3478?transport=tcp",
    "turn:[::1]:3478?transport=tcp",
    "turn:localhost:3478?transport=tcp",
    "http://turn.example.com:443",
  ]) {
    assert.ok(iceUrlSafetyProblem(blocked), blocked);
    const probed = await probeIceServer(blocked, { secret: SECRET, timeoutMs: 500 });
    assert.deepEqual([probed.ok, probed.step], [false, "address"], blocked);
    assert.equal(typeof probed.latencyMs, "number");
  }
  // Verify IP-level checks directly for IPv6 metadata/mapped/NAT64 and default loopback gating.
  for (const ip of ["fd00:ec2::254", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "::ffff:169.254.169.254", "127.0.0.1", "::1"]) {
    assert.equal(isBlockedRelayIp(ip), true, ip);
  }
  assert.equal(isBlockedRelayIp("127.0.0.1", { allowLoopback: true }), false);
  assert.equal(isBlockedRelayIp("::1", { allowLoopback: true }), false);
  assert.equal(isBlockedRelayIp("fd00:ec2::254", { allowLoopback: true }), true);
  assert.equal(isBlockedRelayIp("64:ff9b::a9fe:a9fe", { allowLoopback: true }), true);
  assert.equal(iceUrlSafetyProblem("turns:turn.example.com:443?transport=tcp"), undefined);
  assert.deepEqual(summarizeIceUrls([
    "stun:stun.example.com:3478",
    "turn:turn.example.com:3478?transport=udp",
    "turn:turn.example.com:3478?transport=tcp",
    "turns:turn.example.com:443?transport=tcp",
  ]), {
    total: 4, stunCount: 1, relayCount: 3,
    hasUdpRelay: true, hasTcpRelay: true, hasTlsRelay: true, hasTls443Relay: true,
  });
});

test("the probe verifies authenticated turns: TLS allocations and rejects untrusted certificates (TRN-001, TRN-003)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "ow-turn-tls-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { directory } = await initializeLanHttps(dir, "192.168.10.20", Date.now(), { extraIps: ["127.0.0.1"] });
  const rootPem = await readFile(join(directory, "root.pem"), "utf8");
  const serverPem = await readFile(join(directory, "server.pem"), "utf8");

  const turn = await turnStandIn({ secret: SECRET, udp: false, tcp: false, tls: { key: serverPem, cert: serverPem } });
  t.after(() => turn.close());

  const ok = await probeIceServer(`turns:127.0.0.1:${turn.tlsPort}?transport=tcp`, { secret: SECRET, ca: rootPem, timeoutMs: 1500, allowLoopback: true });
  assert.deepEqual([ok.ok, ok.transport, ok.relay], [true, "tls", true], ok.detail);
  assert.match(ok.detail, /relays over TLS with the workspace's credentials/);
  assert.ok(ok.latencyMs >= 0);
  assert.deepEqual(turn.released, turn.allocations);
  assert.equal(JSON.stringify(ok).includes(SECRET), false);

  // Without trusting the test CA, TLS verification must fail cleanly at the connect step.
  const untrusted = await probeIceServer(`turns:127.0.0.1:${turn.tlsPort}?transport=tcp`, { secret: SECRET, timeoutMs: 1500, allowLoopback: true });
  assert.deepEqual([untrusted.ok, untrusted.step], [false, "connect"]);
  assert.match(untrusted.detail, /TLS certificate/);
});
