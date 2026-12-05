import type { IceServer } from "@open-workspace/core/call";

/*
 * In-page browser network check for Meet (BP43; TRN-002).
 *
 * Uses short-lived per-device ICE servers from `rtc.network.check` to gather host, server-reflexive (STUN) and
 * relay (TURN) candidates through a temporary RTCPeerConnection with a data channel — never requesting camera or
 * microphone capture and always closing the peer connection immediately after gathering completes or times out.
 */

export interface NetworkCheckServerResponse {
  media: { state: "ready" | "not_configured" | "unavailable"; reason?: string; region?: string };
  turn: {
    configured: boolean;
    delivered: boolean;
    hasUdpRelay: boolean;
    hasTcpRelay: boolean;
    hasTlsRelay: boolean;
    hasTls443Relay: boolean;
    credentialTtlSeconds: number;
  };
  iceServers: IceServer[];
  iceTransportPolicy: "all" | "relay";
  guidance: string;
}

export interface CandidateSummary {
  host: number;
  srflx: number;
  prflx: number;
  relay: number;
  protocols: string[];
  relayProtocols: string[];
}

export interface BrowserIceProbe {
  supported: boolean;
  summary: CandidateSummary;
  durationMs: number;
  error?: string;
}

export type NetworkCheckState = "ok" | "degraded" | "failed";

export interface NetworkCheckItem {
  id: "media" | "direct" | "relay";
  state: NetworkCheckState;
  code:
    | "media_ready"
    | "media_not_configured"
    | "media_unavailable"
    | "direct_srflx"
    | "direct_host"
    | "direct_none"
    | "webrtc_unsupported"
    | "relay_gathered_tls443"
    | "relay_gathered"
    | "relay_tls443_configured"
    | "relay_tcp_configured"
    | "relay_udp_only"
    | "relay_misconfigured"
    | "relay_not_configured";
  detail?: string;
}

export interface NetworkCheckReport {
  overall: NetworkCheckState;
  items: NetworkCheckItem[];
  server: NetworkCheckServerResponse;
  browser: BrowserIceProbe;
  canForceRelay: boolean;
}

export interface ParsedCandidate {
  type?: "host" | "srflx" | "prflx" | "relay";
  protocol?: string;
  relayProtocol?: string;
}

/** Extracts candidate type, transport protocol and optional relay protocol from an SDP ICE candidate line. */
export function parseIceCandidateLine(candidate: string): ParsedCandidate {
  const parts = candidate.trim().split(/\s+/);
  const protocol = parts[2]?.toLowerCase();
  const typeIndex = parts.indexOf("typ");
  const rawType = typeIndex >= 0 ? parts[typeIndex + 1]?.toLowerCase() : undefined;
  const type = rawType === "host" || rawType === "srflx" || rawType === "prflx" || rawType === "relay" ? rawType : undefined;
  // Chrome/WebRTC can include relayProtocol on the candidate object or in extensions; check SDP token if present.
  const relayIndex = parts.indexOf("relayProtocol");
  const relayProtocol = relayIndex >= 0 ? parts[relayIndex + 1]?.toLowerCase() : undefined;
  return { type, protocol, relayProtocol };
}

/** Whether `iceServers` includes at least one TURN relay entry (`turn:` or `turns:`). */
export function hasTurnRelayServer(iceServers: IceServer[] | undefined): boolean {
  if (!iceServers?.length) return false;
  return iceServers.some((server) => {
    const list = Array.isArray(server.urls) ? server.urls : [server.urls];
    return list.some((url) => /^turns?:/i.test(url.trim()));
  });
}

export interface GatherBrowserIceOptions {
  iceTransportPolicy?: RTCIceTransportPolicy;
  timeoutMs?: number;
  signal?: AbortSignal;
  PeerConnection?: typeof RTCPeerConnection;
}

/** Gathers browser ICE candidates with a strict timeout and always closes the temporary RTCPeerConnection. */
export async function gatherBrowserIce(iceServers: IceServer[], options: GatherBrowserIceOptions = {}): Promise<BrowserIceProbe> {
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const elapsed = () => Math.max(0, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - startedAt));
  const empty: CandidateSummary = { host: 0, srflx: 0, prflx: 0, relay: 0, protocols: [], relayProtocols: [] };
  const Ctor = options.PeerConnection ?? (typeof RTCPeerConnection !== "undefined" ? RTCPeerConnection : undefined);
  if (!Ctor) return { supported: false, summary: empty, durationMs: elapsed() };
  if (options.signal?.aborted) return { supported: true, summary: empty, durationMs: elapsed() };

  const timeoutMs = options.timeoutMs ?? 2000;
  const protocols = new Set<string>();
  const relayProtocols = new Set<string>();
  const counts = { host: 0, srflx: 0, prflx: 0, relay: 0 };

  let pc: RTCPeerConnection | undefined;
  try {
    pc = new Ctor({
      iceServers: iceServers as RTCIceServer[],
      ...(options.iceTransportPolicy ? { iceTransportPolicy: options.iceTransportPolicy } : {}),
    });
    const peer = pc;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      options.signal?.addEventListener("abort", done, { once: true });
      peer.onicecandidate = (event) => {
        if (!event.candidate) { done(); return; }
        const raw = event.candidate as RTCIceCandidate & { relayProtocol?: string };
        const parsed = parseIceCandidateLine(raw.candidate ?? "");
        const type = (raw.type as ParsedCandidate["type"] | undefined) ?? parsed.type;
        const protocol = (raw.protocol ?? parsed.protocol)?.toLowerCase();
        const relayProtocol = (raw.relayProtocol ?? parsed.relayProtocol)?.toLowerCase();
        if (protocol) protocols.add(protocol);
        if (type === "host") counts.host++;
        else if (type === "srflx") counts.srflx++;
        else if (type === "prflx") counts.prflx++;
        else if (type === "relay") {
          counts.relay++;
          if (relayProtocol) relayProtocols.add(relayProtocol);
          else if (protocol) relayProtocols.add(protocol);
        }
      };
      peer.onicegatheringstatechange = () => {
        if (peer.iceGatheringState === "complete") done();
      };
      peer.createDataChannel("open-workspace-network-check");
      peer.createOffer()
        .then((offer) => (settled ? undefined : peer.setLocalDescription(offer)))
        .catch((err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", done);
          reject(err);
        });
    });
    return {
      supported: true,
      summary: { ...counts, protocols: [...protocols].sort(), relayProtocols: [...relayProtocols].sort() },
      durationMs: elapsed(),
    };
  } catch (error) {
    return {
      supported: true,
      summary: { ...counts, protocols: [...protocols].sort(), relayProtocols: [...relayProtocols].sort() },
      durationMs: elapsed(),
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try { pc?.close(); } catch { /* Already closed. */ }
  }
}

/** Combines server readiness and browser ICE gathering results into structured lobby diagnostics. */
export function evaluateNetworkCheck(server: NetworkCheckServerResponse, browser: BrowserIceProbe): NetworkCheckReport {
  const items: NetworkCheckItem[] = [];

  // 1. Media service readiness.
  if (server.media.state === "ready") {
    items.push({ id: "media", state: "ok", code: "media_ready" });
  } else if (server.media.state === "not_configured") {
    items.push({ id: "media", state: "degraded", code: "media_not_configured", detail: server.media.reason });
  } else {
    items.push({ id: "media", state: "failed", code: "media_unavailable", detail: server.media.reason });
  }

  // 2. Browser WebRTC & direct/NAT connectivity.
  if (!browser.supported) {
    items.push({ id: "direct", state: "failed", code: "webrtc_unsupported" });
  } else if (browser.summary.srflx > 0) {
    items.push({ id: "direct", state: "ok", code: "direct_srflx" });
  } else if (browser.summary.host > 0) {
    items.push({ id: "direct", state: "ok", code: "direct_host" });
  } else {
    items.push({ id: "direct", state: "degraded", code: "direct_none", detail: browser.error });
  }

  // 3. Company network TURN / TLS-443 relay readiness.
  const hasAnyRelay = server.turn.hasUdpRelay || server.turn.hasTcpRelay || server.turn.hasTlsRelay;
  if (server.turn.configured && !server.turn.delivered && hasAnyRelay) {
    items.push({ id: "relay", state: "failed", code: "relay_misconfigured" });
  } else if (!server.turn.configured || !hasAnyRelay) {
    items.push({ id: "relay", state: "degraded", code: "relay_not_configured" });
  } else if (browser.summary.relay > 0) {
    items.push({ id: "relay", state: "ok", code: server.turn.hasTls443Relay ? "relay_gathered_tls443" : "relay_gathered" });
  } else if (server.turn.hasTls443Relay) {
    items.push({ id: "relay", state: "ok", code: "relay_tls443_configured" });
  } else if (server.turn.hasTcpRelay || server.turn.hasTlsRelay) {
    items.push({ id: "relay", state: "degraded", code: "relay_tcp_configured" });
  } else {
    items.push({ id: "relay", state: "degraded", code: "relay_udp_only" });
  }

  const overall: NetworkCheckState = items.some((item) => item.state === "failed")
    ? "failed"
    : items.some((item) => item.state === "degraded")
      ? "degraded"
      : "ok";

  const canForceRelay = server.turn.delivered && hasAnyRelay;
  return { overall, items, server, browser, canForceRelay };
}
