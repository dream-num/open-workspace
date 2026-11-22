import { createHmac, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { connect as connectTcp } from "node:net";
import { connect as connectTls } from "node:tls";
import type { IceServer } from "@open-workspace/core/call";

/*
 * STUN and TURN (RTC-033, R4). Credentials follow the REST API for TURN servers that coturn implements
 * (draft-uberti-behave-turn-rest-00): the user name is the expiry in seconds and the person's id, the password the
 * base64 HMAC-SHA1 of it with the secret the TURN server shares, so that a credential lasts a set time and names who
 * it was made for. A TURN credential lets a browser relay packets; it never replaces the check of who is in the call.
 *
 * The checks a deployment runs (RTC-050) send a STUN binding request to each server over UDP and open a TCP or TLS
 * connection to the others: they say whether the servers answer from here, not that media gets through every network.
 */

export function turnCredential(secret: string, user: string, expiresAt: number) {
  const username = `${Math.floor(expiresAt / 1000)}:${user}`;
  return { username, credential: createHmac("sha1", secret).update(username).digest("base64") };
}

/** The ICE servers for one person: STUN as it is, TURN with a credential that expires. */
export function iceServersFor(urls: string[], secret: string | undefined, user: string, expiresAt: number): IceServer[] {
  const stun = urls.filter((url) => url.startsWith("stun:") || url.startsWith("stuns:"));
  const turn = urls.filter((url) => url.startsWith("turn:") || url.startsWith("turns:"));
  const servers: IceServer[] = [];
  if (stun.length) servers.push({ urls: stun });
  if (turn.length) servers.push({ urls: turn, ...(secret ? turnCredential(secret, user, expiresAt) : {}) });
  return servers;
}

/** A STUN or TURN address taken apart: `turn:host:port?transport=tcp`. */
export function parseIceUrl(url: string): { scheme: "stun" | "stuns" | "turn" | "turns"; host: string; port: number; transport: "udp" | "tcp" } | undefined {
  const match = /^(stuns?|turns?):(\[[^\]]+\]|[^:?]+)(?::(\d+))?(?:\?transport=(udp|tcp))?$/.exec(url.trim());
  if (!match) return undefined;
  const scheme = match[1] as "stun" | "stuns" | "turn" | "turns";
  const secure = scheme.endsWith("s");
  return {
    scheme, host: match[2].replace(/^\[|\]$/g, ""), port: match[3] ? Number(match[3]) : secure ? 5349 : 3478,
    transport: (match[4] as "udp" | "tcp" | undefined) ?? (secure ? "tcp" : "udp"),
  };
}

/** Sends a STUN binding request (RFC 5389) and waits for any answer to it. */
function stunAnswers(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket(host.includes(":") ? "udp6" : "udp4");
    const id = randomBytes(12);
    const request = Buffer.concat([Buffer.from([0x00, 0x01, 0x00, 0x00, 0x21, 0x12, 0xa4, 0x42]), id]);
    const done = (answered: boolean) => { clearTimeout(timer); socket.close(); resolve(answered); };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.on("message", (message) => { if (message.length >= 20 && message.subarray(8, 20).equals(id)) done(true); });
    socket.on("error", () => done(false));
    socket.send(request, port, host, (error) => { if (error) done(false); });
  });
}

function connects(host: string, port: number, secure: boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = secure ? connectTls({ host, port, servername: host, rejectUnauthorized: true }) : connectTcp({ host, port });
    const done = (answered: boolean) => { clearTimeout(timer); socket.destroy(); resolve(answered); };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once(secure ? "secureConnect" : "connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export interface IceCheck { url: string; state: "ok" | "failed"; message: string }

/** Whether each STUN or TURN server answers from where the workspace runs. */
export async function checkIceServers(urls: string[], timeoutMs = 2_000): Promise<IceCheck[]> {
  return Promise.all(urls.map(async (url): Promise<IceCheck> => {
    const parsed = parseIceUrl(url);
    if (!parsed) return { url, state: "failed", message: "This is not a STUN or TURN address, such as turn:turn.example.com:3478?transport=udp." };
    const secure = parsed.scheme === "stuns" || parsed.scheme === "turns";
    const answered = parsed.transport === "udp" && !secure ? await stunAnswers(parsed.host, parsed.port, timeoutMs) : await connects(parsed.host, parsed.port, secure, timeoutMs);
    return answered
      ? { url, state: "ok", message: parsed.transport === "udp" ? "Answers a STUN binding request over UDP." : `Accepts ${secure ? "TLS" : "TCP"} connections.` }
      : { url, state: "failed", message: `No answer from ${parsed.host}:${parsed.port} over ${secure ? "TLS" : parsed.transport.toUpperCase()} within ${timeoutMs / 1000} s.` };
  }));
}
