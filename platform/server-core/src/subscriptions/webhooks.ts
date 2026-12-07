import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { appendAgentUserAgentFromHeaders } from "../agents.ts";
import type { GuardedOutsideTransport, OutsideUpload } from "../outside-transport.ts";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CLOUDEVENTS_JSON, SECRET_PREFIX, webhookHeaders } from "@open-workspace/core/subscription";

/*
 * Signed webhooks (X1, decision 0038): the Standard Webhooks scheme over the CloudEvents envelope, and the rules of
 * where a delivery may go.
 *
 * A delivery is a request the server makes on behalf of whoever subscribed, to an address they chose. Left to
 * itself, that is server-side request forgery: an address of the server's own network, or a name that resolves to
 * one, would let a subscriber reach what only the server can reach, such as a database's port, an administration
 * page or the cloud's metadata service at 169.254.169.254. So an address is https, and every address its name
 * resolves to must be on the public internet; a deployment whose receivers live on its private network allows
 * those, and loopback, link-local, multicast and reserved addresses are never reached. The name is resolved again
 * for each attempt and the connection goes to the address that was checked, so a name that changes its answer
 * between the check and the request (DNS rebinding) gains nothing. Redirects are not followed.
 */

/** A secret as Standard Webhooks writes them: the prefix and 32 random bytes in base64. */
export const newSecret = () => `${SECRET_PREFIX}${randomBytes(32).toString("base64")}`;

const keyOf = (secret: string) => Buffer.from(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret, "base64");

/** The signature of one message with one secret: `v1,` and the HMAC-SHA256 of `id.timestamp.body` in base64. */
export function sign(secret: string, id: string, timestamp: number, body: string) {
  return `v1,${createHmac("sha256", keyOf(secret)).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

/** The headers of a delivery, signed with every secret given: during a rotation, the new and the previous one. */
export function signedHeaders(secrets: string[], id: string, timestamp: number, body: string): Record<string, string> {
  return {
    "content-type": CLOUDEVENTS_JSON,
    [webhookHeaders.id]: id,
    [webhookHeaders.timestamp]: String(timestamp),
    [webhookHeaders.signature]: secrets.map((secret) => sign(secret, id, timestamp, body)).join(" "),
  };
}

/**
 * What a receiver does with a delivery, for the tests and for the guide: the signature must be one of those the
 * header lists, and the time within five minutes of now, so that a recorded delivery cannot be sent again later.
 */
export function verify(secret: string, headers: Record<string, string | string[] | undefined>, body: string, now = Date.now(), toleranceSeconds = 300) {
  const header = (name: string) => { const value = headers[name]; return Array.isArray(value) ? value[0] : value; };
  const id = header(webhookHeaders.id);
  const timestamp = Number(header(webhookHeaders.timestamp));
  const signatures = header(webhookHeaders.signature)?.split(" ") ?? [];
  if (!id || !Number.isInteger(timestamp) || Math.abs(now / 1000 - timestamp) > toleranceSeconds) return false;
  const expected = Buffer.from(sign(secret, id, timestamp, body));
  return signatures.some((given) => {
    const bytes = Buffer.from(given);
    return bytes.length === expected.length && timingSafeEqual(bytes, expected);
  });
}

/** Where an address is: what decides whether a delivery may go there. */
export type AddressKind = "public" | "private" | "loopback" | "local";

const ranges = (entries: [string, number, "ipv4" | "ipv6"][]) => {
  const list = new BlockList();
  for (const [network, prefix, family] of entries) list.addSubnet(network, prefix, family);
  return list;
};
const loopback = ranges([["127.0.0.0", 8, "ipv4"], ["::1", 128, "ipv6"]]);
const privateNetworks = ranges([
  ["10.0.0.0", 8, "ipv4"], ["172.16.0.0", 12, "ipv4"], ["192.168.0.0", 16, "ipv4"], ["100.64.0.0", 10, "ipv4"], ["198.18.0.0", 15, "ipv4"],
  ["fc00::", 7, "ipv6"],
]);
/** Link-local (where cloud metadata services answer), unspecified, multicast, reserved and documentation addresses. */
const neverReached = ranges([
  ["0.0.0.0", 8, "ipv4"], ["169.254.0.0", 16, "ipv4"], ["192.0.0.0", 24, "ipv4"], ["192.0.2.0", 24, "ipv4"], ["198.51.100.0", 24, "ipv4"],
  ["203.0.113.0", 24, "ipv4"], ["224.0.0.0", 4, "ipv4"], ["240.0.0.0", 4, "ipv4"],
  ["::", 128, "ipv6"], ["fe80::", 10, "ipv6"], ["ff00::", 8, "ipv6"], ["2001:db8::", 32, "ipv6"], ["100::", 64, "ipv6"],
]);

/** The sixteen bytes of an IPv6 address, in any of its spellings. */
function ipv6Bytes(address: string): number[] | undefined {
  let text = address.split("%")[0];
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const groupsOf = (part: string | undefined) => part ? part.split(":") : [];
  const groups = tail === undefined ? groupsOf(head) : [...groupsOf(head), ...Array(8 - groupsOf(head).length - groupsOf(tail).length).fill("0"), ...groupsOf(tail)];
  if (groups.length !== 8) return undefined;
  return groups.flatMap((group) => { const value = parseInt(group, 16); return [value >> 8, value & 255]; });
}

/** The IPv4 address an IPv6 one stands for: mapped (`::ffff:10.0.0.1`) or translated (NAT64, `64:ff9b::/96`). */
function embeddedIPv4(address: string) {
  const bytes = ipv6Bytes(address);
  if (!bytes) return undefined;
  const zero = (from: number, to: number) => bytes.slice(from, to).every((value) => value === 0);
  const mapped = zero(0, 10) && bytes[10] === 255 && bytes[11] === 255;
  const translated = bytes[0] === 0 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && zero(4, 12);
  return mapped || translated ? bytes.slice(12).join(".") : undefined;
}

/** Where an IP address is. An IPv4 address written as IPv6 is judged as the IPv4 it stands for. */
export function addressKind(address: string): AddressKind {
  const family = isIP(address) === 6 ? "ipv6" : "ipv4";
  const embedded = family === "ipv6" ? embeddedIPv4(address) : undefined;
  if (embedded) return addressKind(embedded);
  if (loopback.check(address, family)) return "loopback";
  if (neverReached.check(address, family)) return "local";
  if (privateNetworks.check(address, family)) return "private";
  return "public";
}

export interface AddressRules {
  /** Lets deliveries reach private networks (`WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES`). */
  privateNetworks: boolean;
  /** Lets deliveries reach this machine over plain HTTP, for the tests' receiver (`WORKSPACE_TESTING`). */
  loopback: boolean;
}

const may = (kind: AddressKind, rules: AddressRules) => kind === "public" || (kind === "private" && rules.privateNetworks) || (kind === "loopback" && rules.loopback);
const why = (kind: AddressKind) => kind === "private"
  ? "a private network, which this deployment does not let deliveries reach (WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES)"
  : kind === "loopback" ? "the workspace server's own machine" : "a link-local, multicast or reserved address";

/** The host an address names, without the brackets of an IPv6 literal. */
const hostOf = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, "$1");

/** Checks an address's form: https, or plain HTTP to this machine for the tests; no user name or password in it. */
export function addressForm(address: string, rules: AddressRules): URL {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new WorkspaceError("invalid_input", "The address is not a URL. Give an https address, such as https://hooks.example.com/workspace.");
  }
  if (url.username || url.password) throw new WorkspaceError("invalid_input", "Put no user name or password in the address: deliveries are signed instead.");
  const host = hostOf(url);
  const local = host === "localhost" || (isIP(host) !== 0 && addressKind(host) === "loopback");
  if (url.protocol === "https:" || (url.protocol === "http:" && rules.loopback && local)) return url;
  throw new WorkspaceError("invalid_input", `The address must start with https:// (it is ${url.protocol.slice(0, -1)}).`);
}

/** The addresses a host name stands for, every one of them, as the system resolves them. */
const resolveAll = (host: string) => new Promise<LookupAddress[]>((resolve, reject) =>
  lookup(host, { all: true, verbatim: true }, (error, found) => error ? reject(error) : resolve(found)));

/**
 * Checks an address before it is kept: its form, and where its host is now. Refuses it with the reason when any
 * address its name resolves to may not be reached; a name that does not resolve is refused as well.
 */
export async function checkAddress(address: string, rules: AddressRules): Promise<string> {
  const url = addressForm(address, rules);
  const host = hostOf(url);
  const found = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolveAll(host).catch(() => {
    throw new WorkspaceError("invalid_input", `${host} does not resolve to an address. Check the name.`);
  });
  for (const entry of found) {
    const kind = addressKind(entry.address);
    if (!may(kind, rules)) throw new WorkspaceError("invalid_input", `${host} is ${why(kind)}, which deliveries do not go to.`);
  }
  return url.toString();
}

/** A delivery's request, as the transport sends it. */
export interface Outgoing {
  address: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
  rules: AddressRules;
}

/** How a delivery went: the status when the address answered, `retryAfterMs` when it asked to wait, `error` when it did not answer. */
export interface Answer {
  status?: number;
  retryAfterMs?: number;
  error?: string;
  durationMs: number;
}

export type Transport = (outgoing: Outgoing) => Promise<Answer>;

/** `Retry-After`, as seconds or as an HTTP date, in milliseconds from now. */
export function retryAfter(value: string | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * A host name's lookup for Node's client that refuses a name any of whose addresses may not be reached, so that the
 * connection goes to an address that was checked. Whoever makes a request for someone else to an address they chose
 * uses it: deliveries here, and the calls a flow makes through an outside connection (modules/automation, X6).
 */
export function guardedLookup(rules: AddressRules) {
  return ((name: string, options: { all?: boolean }, callback: (...answer: unknown[]) => void) => {
    lookup(name, { all: true, verbatim: true }, (error, found) => {
      if (error) return callback(error);
      const refused = found.find((entry) => !may(addressKind(entry.address), rules));
      if (refused) return callback(Object.assign(new Error(`${name} resolves to ${why(addressKind(refused.address))}, which deliveries do not go to.`), { code: "EREFUSEDADDRESS" }));
      if (options.all) return callback(null, found);
      callback(null, found[0].address, found[0].family);
    });
  }) as never;
}

/** Why a literal IP address may not be reached under the rules, or `undefined` when it may. */
export function refusedAddress(address: string, rules: AddressRules): string | undefined {
  const kind = addressKind(address);
  return may(kind, rules) ? undefined : `${address} is ${why(kind)}, which deliveries do not go to.`;
}

/**
 * Sends a delivery with Node's own client: one POST, no redirect followed, the answer's body read and dropped, the
 * host resolved through a lookup that refuses what may not be reached, so the connection goes where was checked.
 */
export const send: Transport = outgoing => requestOnce(outgoing, "POST", false);

const bodyLimit = 64 * 1024;
type BodyAnswer = Answer & { body?: string };

export const sendPublic: GuardedOutsideTransport = async ({ url, headers, method, body, upload, timeoutMs }) => {
  if (upload && (body || method !== "POST" || !Number.isSafeInteger(upload.size) || upload.size < 0 || !/^[0-9a-f]{64}$/.test(upload.sha256))) throw new WorkspaceError("invalid_input", "Invalid file upload.");
  if (Buffer.byteLength(body) > bodyLimit) throw new WorkspaceError("invalid_input", "The outside request exceeds the body limit.");
  const outgoing = { address: url, headers, body, timeoutMs, rules: { privateNetworks: false, loopback: false } };
  const answer = upload ? await sendApprovedUpload(outgoing, upload) : await requestOnce(outgoing, method, true);
  if (answer.status === undefined || answer.body === undefined) throw new WorkspaceError("unavailable", "The public HTTPS service could not deliver a bounded response.");
  return { status: answer.status, body: answer.body, retryAfterMs: answer.retryAfterMs };
};

/** The entire approved file must match before any part of it leaves the workspace. */
async function sendApprovedUpload(outgoing: Outgoing, upload: OutsideUpload): Promise<BodyAnswer> {
  const directory = await mkdtemp(join(tmpdir(), "workspace-upload-"));
  const path = join(directory, "bytes");
  try {
    await pipeline(Readable.from(verifiedUpload(upload)), createWriteStream(path, { flags: "wx", mode: 0o600 }));
    await upload.authorize?.();
    return await requestOnce(outgoing, "POST", true, { path, size: upload.size });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function requestOnce(outgoing: Outgoing, method: string, keepBody: boolean, upload?: { path: string; size: number }): Promise<BodyAnswer> {
  return new Promise((resolve) => {
    const started = performance.now();
    const ended = (answer: Omit<BodyAnswer, "durationMs">) => resolve({ ...answer, durationMs: Math.round(performance.now() - started) });
    let url: URL;
    try {
      url = addressForm(outgoing.address, outgoing.rules);
    } catch (error) {
      ended({ error: error instanceof Error ? error.message : String(error) });
      return;
    }
    const host = hostOf(url);
    if (isIP(host) && !may(addressKind(host), outgoing.rules)) {
      ended({ error: `${host} is ${why(addressKind(host))}, which deliveries do not go to.` });
      return;
    }
    let written: Promise<void> | undefined;
    const made = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method, lookup: guardedLookup(outgoing.rules), timeout: outgoing.timeoutMs,
      // A public-only caller must never borrow a webhook socket opened under another address policy.
      agent: outgoing.rules.privateNetworks || outgoing.rules.loopback ? undefined : false,
      headers: { ...outgoing.headers, "content-length": String(upload?.size ?? Buffer.byteLength(outgoing.body)), "user-agent": appendAgentUserAgentFromHeaders("OpenWorkspace-Webhooks/1.0", outgoing.headers) },
    }, (response: IncomingMessage) => {
      const wait = retryAfter(response.headers["retry-after"]);
      const status = { status: response.statusCode, ...(wait !== undefined ? { retryAfterMs: wait } : {}) };
      if (!keepBody) ended(status);
      const chunks: Buffer[] = [];
      let read = 0;
      response.on("data", (chunk: Buffer) => {
        read += chunk.length;
        if (read > bodyLimit) {
          ended({ error: "The response exceeds the body limit." });
          response.destroy();
        } else if (keepBody) chunks.push(chunk);
      });
      response.on("end", () => {
        if (keepBody) void Promise.resolve(written).then(() => ended({ ...status, body: Buffer.concat(chunks).toString("utf8") }),
          () => ended({ error: "The approved file upload did not finish." }));
      });
      response.on("error", () => ended({ error: "The response was interrupted." }));
      response.on("close", () => clearTimeout(limit));
    });
    // However slowly the address answers, the attempt ends in time.
    const limit = setTimeout(() => made.destroy(new Error(`The address did not answer within ${outgoing.timeoutMs / 1000} seconds.`)), outgoing.timeoutMs);
    made.on("timeout", () => made.destroy(new Error(`The address did not answer within ${outgoing.timeoutMs / 1000} seconds.`)));
    made.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(limit);
      ended({ error: error.code && error.code !== "EREFUSEDADDRESS" ? `${error.code}: ${error.message}` : error.message });
    });
    if (upload) {
      written = pipeline(createReadStream(upload.path), made);
      void written.catch(() => made.destroy(new Error("The file could not be sent as approved.")));
    } else made.end(outgoing.body);
  });
}


/** Never stage more than the reviewed length and require its full digest before the private file can be sent. */
async function* verifiedUpload(upload: OutsideUpload) {
  const digest = createHash("sha256");
  let size = 0;
  for await (const bytes of upload.bytes) {
    size += bytes.length;
    if (size > upload.size) throw new Error("The file exceeded its approved size.");
    digest.update(bytes);
    yield bytes;
  }
  if (size !== upload.size || digest.digest("hex") !== upload.sha256) throw new Error("The file changed after approval.");
}
