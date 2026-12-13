import assert from "node:assert/strict";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";

/** Only browser controls forwarded to loopback. RTP stays on an explicitly selected private interface. */
export function generatorHosts(available: number) {
  const controls = (process.env.MEET_RECEIVER_PORTS || "").split(",").filter(Boolean).map(Number);
  const listenIp = process.env.MEET_MEDIA_LAN_IP || "127.0.0.1";
  if (controls.length) {
    assert.ok(controls.length <= available && controls.length <= 16 && new Set(controls).size === controls.length);
    assert.ok(controls.every(port => Number.isInteger(port) && port >= 1024 && port <= 65535), "Use distinct loopback control ports");
    assert.ok(isIPv4(listenIp) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2[0-9]|3[01])\.)/.test(listenIp), "Distributed media needs a private IPv4 interface");
    assert.ok(Object.values(networkInterfaces()).flat().some(link => link?.address === listenIp && !link.internal), "The director must own the private media address");
  } else assert.equal(listenIp, "127.0.0.1", "The default profile uses loopback");
  return { controls, listenIp };
}
