import { createHash, createHmac, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { lookup } from "node:dns/promises";
import { connect as tcp, type Socket } from "node:net";
import { connect as tls } from "node:tls";
import { iceUrlSafetyProblem, isBlockedRelayIp, parseIceUrl, turnCredential, type IceAddress } from "./turn.ts";

/*
 * Whether a deployment's STUN and TURN servers answer, asked the way a browser asks them (R4; RTC-033, RTC-050,
 * RAT-16). A STUN server is sent a Binding request (RFC 8489); a TURN server is asked for an allocation (RFC 8656)
 * with a credential made as a device's is (turn.ts), and the allocation is given back at once. Each address is tried
 * over the transport it names, UDP, TCP or TLS, so that a check says which way through is open and which is not, and
 * at which step it stopped: finding the host, reaching it, its answer, the credentials, the relay.
 *
 * This is the workspace's own small client of the protocol, as much of it as these two questions need, written with
 * node:crypto, node:dgram, node:net and node:tls. It does not prove that a browser behind a given firewall gets its
 * media through: that needs the browser itself (tests/calls-network.spec.ts).
 */

const MAGIC = 0x2112a442;
const TYPE = { binding: 0x0001, bindingOk: 0x0101, allocate: 0x0003, allocateOk: 0x0103, allocateError: 0x0113, refresh: 0x0004 } as const;
const ATTRIBUTE = {
  username: 0x0006, integrity: 0x0008, errorCode: 0x0009, lifetime: 0x000d, realm: 0x0014, nonce: 0x0015,
  relayed: 0x0016, transport: 0x0019, mapped: 0x0020, software: 0x8022,
} as const;
/** REQUESTED-TRANSPORT: the relay speaks UDP to the media service, whichever way the device reaches the relay. */
const UDP_PROTOCOL = 17;

export type ProbeStep = "address" | "connect" | "answer" | "credentials" | "relay";
export interface IceProbe {
  url: string;
  relay: boolean;
  transport: IceAddress["transport"];
  ok: boolean;
  /** Where it stopped, when it did. */
  step?: ProbeStep;
  /** Round-trip probe duration in milliseconds. */
  latencyMs: number;
  /** What it found, in words for an administrator. Never a credential. */
  detail: string;
}

/** A STUN message: its type, its transaction and its attributes, the first of each type. */
export interface StunMessage { type: number; transaction: Buffer; attributes: Map<number, Buffer> }

/** Writes a STUN message. With `key`, a MESSAGE-INTEGRITY over everything before it (RFC 8489, section 14.5). */
export function encodeStun(type: number, transaction: Buffer, attributes: [number, Buffer][], key?: Buffer): Buffer {
  const parts = attributes.map(([kind, value]) => {
    const padded = Buffer.alloc(4 + Math.ceil(value.length / 4) * 4);
    padded.writeUInt16BE(kind, 0);
    padded.writeUInt16BE(value.length, 2);
    value.copy(padded, 4);
    return padded;
  });
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(body.length + (key ? 24 : 0), 2);
  header.writeUInt32BE(MAGIC, 4);
  transaction.copy(header, 8);
  if (!key) return Buffer.concat([header, body]);
  const integrity = Buffer.alloc(24);
  integrity.writeUInt16BE(ATTRIBUTE.integrity, 0);
  integrity.writeUInt16BE(20, 2);
  createHmac("sha1", key).update(Buffer.concat([header, body])).digest().copy(integrity, 4);
  return Buffer.concat([header, body, integrity]);
}

/** Reads a STUN message, or nothing when the bytes are not one. */
export function decodeStun(data: Buffer): StunMessage | undefined {
  if (data.length < 20 || data.readUInt32BE(4) !== MAGIC || (data[0] & 0xc0) !== 0) return undefined;
  const length = data.readUInt16BE(2);
  if (data.length < 20 + length) return undefined;
  const attributes = new Map<number, Buffer>();
  for (let at = 20; at + 4 <= 20 + length;) {
    const kind = data.readUInt16BE(at), size = data.readUInt16BE(at + 2);
    if (at + 4 + size > 20 + length) return undefined;
    if (!attributes.has(kind)) attributes.set(kind, data.subarray(at + 4, at + 4 + size));
    at += 4 + Math.ceil(size / 4) * 4;
  }
  return { type: data.readUInt16BE(0), transaction: data.subarray(8, 20), attributes };
}

/** Whether a message's MESSAGE-INTEGRITY was made with this key. */
export function stunIntegrityHolds(data: Buffer, key: Buffer): boolean {
  const message = decodeStun(data);
  const given = message?.attributes.get(ATTRIBUTE.integrity);
  if (!message || !given) return false;
  const end = given.byteOffset - data.byteOffset - 4;
  const head = Buffer.from(data.subarray(0, end));
  head.writeUInt16BE(end - 20 + 24, 2);
  return createHmac("sha1", key).update(head).digest().equals(given);
}

/** The long-term key of TURN (RFC 8489, section 9.2.2): MD5 of username, realm and password. */
export const stunKey = (username: string, realm: string, password: string) => createHash("md5").update(`${username}:${realm}:${password}`).digest();

/** An XOR-MAPPED-ADDRESS or XOR-RELAYED-ADDRESS, as text. */
export function xorAddress(value: Buffer | undefined, transaction: Buffer): string | undefined {
  if (!value || value.length < 8) return undefined;
  const port = value.readUInt16BE(2) ^ (MAGIC >>> 16);
  if (value[1] === 0x01) return `${[0, 1, 2, 3].map((index) => value[4 + index] ^ ((MAGIC >>> (24 - 8 * index)) & 0xff)).join(".")}:${port}`;
  if (value[1] === 0x02 && value.length >= 20) {
    const mask = Buffer.concat([Buffer.from([0x21, 0x12, 0xa4, 0x42]), transaction]);
    const bytes = Buffer.from(value.subarray(4, 20).map((byte, index) => byte ^ mask[index]));
    return `[${Array.from({ length: 8 }, (_, index) => bytes.readUInt16BE(index * 2).toString(16)).join(":")}]:${port}`;
  }
  return undefined;
}
/** Writes an XOR address attribute's value. */
export function encodeXorAddress(address: string, port: number): Buffer {
  const value = Buffer.alloc(8);
  value[1] = 0x01;
  value.writeUInt16BE(port ^ (MAGIC >>> 16), 2);
  address.split(".").map(Number).forEach((byte, index) => { value[4 + index] = byte ^ ((MAGIC >>> (24 - 8 * index)) & 0xff); });
  return value;
}

const errorOf = (message: StunMessage) => {
  const value = message.attributes.get(ATTRIBUTE.errorCode);
  return value && value.length >= 4 ? { code: (value[2] & 0x07) * 100 + value[3], reason: value.subarray(4).toString("utf8") } : undefined;
};

/** One way to one server: a request out, the answer with the same transaction back. */
interface Wire { ask(message: Buffer, transaction: Buffer): Promise<StunMessage & { raw: Buffer }>; close(): void }
class Unanswered extends Error {}

async function open(address: IceAddress, ip: string, family: number, timeoutMs: number, ca?: string | Buffer): Promise<Wire> {
  const pending = new Map<string, (message: StunMessage & { raw: Buffer }) => void>();
  const deliver = (raw: Buffer) => {
    const message = decodeStun(raw);
    if (message) pending.get(message.transaction.toString("hex"))?.({ ...message, raw });
  };
  const wait = (transaction: Buffer, send: () => void, resend: boolean) => new Promise<StunMessage & { raw: Buffer }>((resolve, reject) => {
    const key = transaction.toString("hex");
    let delay = 500;
    let retry: NodeJS.Timeout | undefined;
    const again = () => { send(); if (resend) retry = setTimeout(again, delay *= 2); };
    const limit = setTimeout(() => { clearTimeout(retry); pending.delete(key); reject(new Unanswered()); }, timeoutMs);
    pending.set(key, (message) => { clearTimeout(limit); clearTimeout(retry); pending.delete(key); resolve(message); });
    again();
  });
  if (address.transport === "udp") {
    const socket = createSocket(family === 6 ? "udp6" : "udp4");
    socket.on("message", deliver);
    socket.on("error", () => undefined);
    return {
      ask: (message, transaction) => wait(transaction, () => socket.send(message, address.port, ip), true),
      close: () => { try { socket.close(); } catch { /* Closed already. */ } },
    };
  }
  const socket: Socket = await new Promise((resolve, reject) => {
    const made: Socket = address.transport === "tls"
      ? tls({ host: ip, port: address.port, servername: /^[\d.]+$|:/.test(address.host) ? undefined : address.host, ...(ca ? { ca } : {}), timeout: timeoutMs }, () => resolve(made))
      : tcp({ host: ip, port: address.port, timeout: timeoutMs }, () => resolve(made));
    made.once("error", reject);
    made.once("timeout", () => { made.destroy(); reject(new Unanswered()); });
  });
  socket.setTimeout(0);
  socket.on("error", () => undefined);
  // Over a stream, a STUN message is framed by its own header's length (RFC 8489, section 6.2.2).
  let buffered = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 20 && buffered.length >= 20 + buffered.readUInt16BE(2)) {
      const size = 20 + buffered.readUInt16BE(2);
      deliver(buffered.subarray(0, size));
      buffered = buffered.subarray(size);
    }
  });
  return { ask: (message, transaction) => wait(transaction, () => socket.write(message), false), close: () => socket.destroy() };
}

export interface ProbeOptions {
  /** The shared secret the deployment's TURN servers check credentials with. */
  secret?: string;
  now?: number;
  timeoutMs?: number;
  /** Optional trusted CA certificate (PEM) for verifying TLS TURN relays in tests or private CAs. */
  ca?: string | Buffer;
  /** Permits probing loopback targets (`127.0.0.0/8`, `::1`, `localhost`) in tests; defaults to `false`. */
  allowLoopback?: boolean;
}

/** Asks one STUN or TURN address what a browser would, and says how far it got. */
export async function probeIceServer(url: string, options: ProbeOptions = {}): Promise<IceProbe> {
  const startedAt = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - startedAt));
  const address = parseIceUrl(url);
  if (!address) return { url, relay: false, transport: "udp", ok: false, step: "address", latencyMs: elapsed(), detail: "This is not a STUN or TURN address." };
  const safety = iceUrlSafetyProblem(url, { allowLoopback: options.allowLoopback });
  if (safety) return { url: address.url, relay: address.relay, transport: address.transport, ok: false, step: "address", latencyMs: elapsed(), detail: safety };
  const timeoutMs = options.timeoutMs ?? 5000;
  const way = address.transport.toUpperCase();
  const result = (ok: boolean, detail: string, step?: ProbeStep): IceProbe => ({ url: address.url, relay: address.relay, transport: address.transport, ok, ...(step ? { step } : {}), latencyMs: elapsed(), detail });
  let resolved: { address: string; family: number }[];
  try { resolved = await lookup(address.host, { all: true }); } catch { return result(false, `Its host name does not resolve.`, "address"); }
  if (!resolved.length) return result(false, `Its host name does not resolve.`, "address");
  if (resolved.some((record) => isBlockedRelayIp(record.address, { allowLoopback: options.allowLoopback }))) {
    return result(false, "Relay addresses cannot target link-local, cloud metadata, unspecified, or loopback addresses.", "address");
  }
  const { address: ip, family } = resolved[0];
  let wire: Wire;
  try { wire = await open(address, ip, family, timeoutMs, options.ca); } catch (error) {
    return result(false, error instanceof Unanswered ? `It cannot be reached over ${way} within ${timeoutMs / 1000} s.`
      : address.transport === "tls" && /certificate|self.signed|altname/i.test(String((error as Error)?.message)) ? "Its TLS certificate is not valid for its host name."
      : `It refused the connection over ${way}.`, "connect");
  }
  const ask = async (type: number, attributes: [number, Buffer][], key?: Buffer) => {
    const transaction = randomBytes(12);
    return wire.ask(encodeStun(type, transaction, attributes, key), transaction).then((message) => ({ ...message, transaction }));
  };
  try {
    if (!address.relay) {
      const answer = await ask(TYPE.binding, []);
      if (answer.type !== TYPE.bindingOk) return result(false, "It answered a Binding request with an error.", "answer");
      const seen = xorAddress(answer.attributes.get(ATTRIBUTE.mapped), answer.transaction);
      return result(true, `It answers over ${way}${seen ? `, and sees the workspace's server at ${seen}` : ""}.`);
    }
    const requested: [number, Buffer] = [ATTRIBUTE.transport, Buffer.from([UDP_PROTOCOL, 0, 0, 0])];
    const challenge = await ask(TYPE.allocate, [requested]);
    if (challenge.type === TYPE.allocateOk) {
      return result(false, "It gave a relay without any credentials: anyone who finds it can use it. Turn on its authentication (coturn: use-auth-secret).", "credentials");
    }
    const refused = errorOf(challenge);
    const realm = challenge.attributes.get(ATTRIBUTE.realm), nonce = challenge.attributes.get(ATTRIBUTE.nonce);
    if (refused?.code !== 401 || !realm || !nonce) return result(false, `It refused an allocation${refused ? ` with ${refused.code}` : ""} before asking for credentials.`, "answer");
    if (!options.secret) return result(false, "It asks for credentials, and no TURN secret is set to make them (WORKSPACE_RTC_TURN_SECRET).", "credentials");
    const { username, credential } = turnCredential(options.secret, "deployment-check", Math.floor((options.now ?? Date.now()) / 1000) + 60);
    const key = stunKey(username, realm.toString("utf8"), credential);
    const signed = (more: [number, Buffer][], fresh: Buffer) => [...more, [ATTRIBUTE.username, Buffer.from(username)], [ATTRIBUTE.realm, realm], [ATTRIBUTE.nonce, fresh]] as [number, Buffer][];
    let allocated = await ask(TYPE.allocate, signed([requested], nonce), key);
    // A nonce that went stale in between is answered with a new one, once (RFC 8489, section 9.2.4).
    const stale = errorOf(allocated);
    if (stale?.code === 438 && allocated.attributes.get(ATTRIBUTE.nonce)) allocated = await ask(TYPE.allocate, signed([requested], allocated.attributes.get(ATTRIBUTE.nonce)!), key);
    if (allocated.type !== TYPE.allocateOk) {
      const error = errorOf(allocated);
      if (error?.code === 401) return result(false, "It refused the credentials the workspace makes: its secret (coturn: static-auth-secret) is not the workspace's (WORKSPACE_RTC_TURN_SECRET).", "credentials");
      return result(false, `It refused to relay${error ? `: ${error.code}${error.reason ? ` ${error.reason}` : ""}` : ""}. A quota or its capacity may be reached.`, "relay");
    }
    const relayed = xorAddress(allocated.attributes.get(ATTRIBUTE.relayed), allocated.transaction);
    // The allocation is given back at once: a check uses no relay for longer than it takes.
    const lifetime = Buffer.alloc(4);
    await ask(TYPE.refresh, signed([[ATTRIBUTE.lifetime, lifetime]], allocated.attributes.get(ATTRIBUTE.nonce) ?? nonce), key).catch(() => undefined);
    return result(true, `It relays over ${way} with the workspace's credentials${relayed ? `, from ${relayed}` : ""}.`);
  } catch (error) {
    if (error instanceof Unanswered) return result(false, `It does not answer over ${way} within ${timeoutMs / 1000} s: a firewall may block it, or nothing listens there.`, "answer");
    return result(false, `It could not be asked over ${way}.`, "answer");
  } finally {
    wire.close();
  }
}

export const stunTypes = TYPE;
export const stunAttributes = ATTRIBUTE;
