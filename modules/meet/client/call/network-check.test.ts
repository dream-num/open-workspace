import assert from "node:assert/strict";
import { test } from "node:test";
import {
  evaluateNetworkCheck,
  gatherBrowserIce,
  hasTurnRelayServer,
  parseIceCandidateLine,
  type NetworkCheckServerResponse,
} from "./network-check.ts";

test("parseIceCandidateLine extracts candidate type, protocol, and relayProtocol", () => {
  assert.deepEqual(
    parseIceCandidateLine("candidate:1 1 udp 2122260223 192.168.1.10 54321 typ host"),
    { type: "host", protocol: "udp", relayProtocol: undefined },
  );
  assert.deepEqual(
    parseIceCandidateLine("candidate:2 1 udp 1686052607 203.0.113.5 54322 typ srflx raddr 192.168.1.10 rport 54321"),
    { type: "srflx", protocol: "udp", relayProtocol: undefined },
  );
  assert.deepEqual(
    parseIceCandidateLine("candidate:3 1 tcp 41885439 203.0.113.20 49152 typ relay raddr 203.0.113.5 rport 443 relayProtocol tls"),
    { type: "relay", protocol: "tcp", relayProtocol: "tls" },
  );
  assert.equal(hasTurnRelayServer([{ urls: ["stun:stun.example.com:3478"] }]), false);
  assert.equal(hasTurnRelayServer([{ urls: ["turns:turn.example.com:443?transport=tcp"] }]), true);
});

test("gatherBrowserIce gathers candidates, forwards iceTransportPolicy, and always closes RTCPeerConnection", async () => {
  let receivedConfig: RTCConfiguration | undefined;
  let closed = false;

  class FakePeerConnection {
    onicecandidate: ((event: { candidate: Partial<RTCIceCandidate> | null }) => void) | null = null;
    onicegatheringstatechange: (() => void) | null = null;
    iceGatheringState = "new";
    constructor(config: RTCConfiguration) { receivedConfig = config; }
    createDataChannel() { return {}; }
    async createOffer() { return { type: "offer", sdp: "v=0" }; }
    async setLocalDescription() {
      queueMicrotask(() => {
        this.onicecandidate?.({ candidate: { candidate: "candidate:1 1 udp 2122260223 192.168.1.2 50000 typ host" } });
        this.onicecandidate?.({ candidate: { candidate: "candidate:2 1 udp 1686052607 198.51.100.2 50001 typ srflx" } });
        this.onicecandidate?.({ candidate: { candidate: "candidate:3 1 tcp 41885439 203.0.113.20 49152 typ relay relayProtocol tls", type: "relay", protocol: "tcp" } });
        this.iceGatheringState = "complete";
        this.onicecandidate?.({ candidate: null });
      });
    }
    close() { closed = true; }
  }

  const probe = await gatherBrowserIce(
    [{ urls: ["turns:turn.example.com:443?transport=tcp"], username: "1900000000:check-1", credential: "sig" }],
    { iceTransportPolicy: "relay", timeoutMs: 500, PeerConnection: FakePeerConnection as unknown as typeof RTCPeerConnection },
  );

  assert.equal(receivedConfig?.iceTransportPolicy, "relay");
  assert.equal(closed, true);
  assert.equal(probe.supported, true);
  assert.deepEqual(probe.summary, { host: 1, srflx: 1, prflx: 0, relay: 1, protocols: ["tcp", "udp"], relayProtocols: ["tls"] });
});

test("evaluateNetworkCheck reports TLS 443 readiness, UDP-only degradation, and misconfigured TURN clearly", () => {
  const readyServer: NetworkCheckServerResponse = {
    media: { state: "ready" },
    turn: { configured: true, delivered: true, hasUdpRelay: true, hasTcpRelay: true, hasTlsRelay: true, hasTls443Relay: true, credentialTtlSeconds: 300 },
    iceServers: [{ urls: ["turns:turn.example.com:443?transport=tcp"], username: "1900000000:check-1", credential: "sig" }],
    iceTransportPolicy: "all",
    guidance: "Ready",
  };
  const okReport = evaluateNetworkCheck(readyServer, {
    supported: true, durationMs: 42,
    summary: { host: 1, srflx: 1, prflx: 0, relay: 1, protocols: ["tcp", "udp"], relayProtocols: ["tls"] },
  });
  assert.equal(okReport.overall, "ok");
  assert.equal(okReport.canForceRelay, true);
  assert.equal(okReport.items.find((i) => i.id === "relay")?.code, "relay_gathered_tls443");

  const unconfigured = evaluateNetworkCheck({
    ...readyServer,
    media: { state: "not_configured", reason: "No media" },
    turn: { configured: false, delivered: false, hasUdpRelay: false, hasTcpRelay: false, hasTlsRelay: false, hasTls443Relay: false, credentialTtlSeconds: 300 },
    iceServers: [],
  }, {
    supported: true, durationMs: 12,
    summary: { host: 1, srflx: 0, prflx: 0, relay: 0, protocols: ["udp"], relayProtocols: [] },
  });
  assert.equal(unconfigured.overall, "degraded");
  assert.equal(unconfigured.canForceRelay, false);
  assert.equal(unconfigured.items.find((i) => i.id === "relay")?.code, "relay_not_configured");

  const missingSecret = evaluateNetworkCheck({
    ...readyServer,
    turn: { configured: true, delivered: false, hasUdpRelay: false, hasTcpRelay: false, hasTlsRelay: true, hasTls443Relay: true, credentialTtlSeconds: 300 },
    iceServers: [],
  }, {
    supported: false, durationMs: 1,
    summary: { host: 0, srflx: 0, prflx: 0, relay: 0, protocols: [], relayProtocols: [] },
    error: "No WebRTC",
  });
  assert.equal(missingSecret.overall, "failed");
  assert.equal(missingSecret.canForceRelay, false);
  assert.equal(missingSecret.items.find((i) => i.id === "relay")?.code, "relay_misconfigured");
  assert.equal(missingSecret.items.find((i) => i.id === "direct")?.code, "webrtc_unsupported");
  assert.equal(missingSecret.items.find((i) => i.id === "direct")?.detail, undefined, "uses localized message for unsupported WebRTC");
});

test("gatherBrowserIce aborts cleanly via AbortSignal and closes RTCPeerConnection", async () => {
  let closed = false;
  class HangingPeerConnection {
    onicecandidate: unknown = null;
    onicegatheringstatechange: unknown = null;
    iceGatheringState = "gathering";
    createDataChannel() { return {}; }
    async createOffer() { return { type: "offer", sdp: "v=0" }; }
    async setLocalDescription() {}
    close() { closed = true; }
  }
  const controller = new AbortController();
  const pending = gatherBrowserIce([], {
    timeoutMs: 10_000,
    signal: controller.signal,
    PeerConnection: HangingPeerConnection as unknown as typeof RTCPeerConnection,
  });
  queueMicrotask(() => controller.abort());
  const result = await pending;
  assert.equal(closed, true);
  assert.equal(result.supported, true);
});
