import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { WorkspaceError } from "@open-workspace/core/errors";

/*
 * Remote pictures fetched by the workspace for a reader who asked (E4; MAIL-060, MAT-10): the sender's server sees the
 * workspace's address and a request without the reader's cookies, language or browser, not the reader. Only the
 * pictures a message names are fetched (the service checks that), only pictures are answered, each within a size and
 * a time, and never from this machine or a private network, so that a message cannot make the workspace reach what
 * stands behind it. The address a name resolves to is the one connected to, checked before the connection is made.
 */

/** What a picture may weigh and how long fetching it may take. Gmail's image proxy gives no figure; these are the workspace's. */
export const REMOTE_PICTURE_BYTES = 5 * 1024 * 1024;
export const REMOTE_PICTURE_MS = 10_000;
/** How many redirects are followed, each checked as the first address is. */
const REDIRECTS = 3;
/** What the sender's server sees of who asked: the workspace, not a browser. */
export const REMOTE_USER_AGENT = "Open Workspace image proxy";

/**
 * Hosts a server run for the tests may reach although they are on this machine (fixture.ts), so that a test can stand
 * for a sender's server. Empty everywhere else.
 */
export const testRemoteHosts: string[] = [];

/** Parses an IPv6 literal (with optional brackets, zone id, `::`, and embedded dotted-quad IPv4) into 8 16-bit groups. */
export function parseIpv6Groups(raw: string): number[] | undefined {
  const bare = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (!bare || isIP(bare) !== 6) return undefined;
  let expanded = bare;
  const lastColon = bare.lastIndexOf(":");
  if (lastColon >= 0 && bare.slice(lastColon + 1).includes(".")) {
    const v4 = bare.slice(lastColon + 1);
    if (isIP(v4) !== 4) return undefined;
    const octets = v4.split(".").map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    expanded = `${bare.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = expanded.split("::");
  if (halves.length > 2) return undefined;
  const parsePart = (part: string) => {
    if (!part) return [];
    const pieces = part.split(":");
    const nums: number[] = [];
    for (const piece of pieces) {
      if (!/^[0-9a-f]{1,4}$/.test(piece)) return undefined;
      nums.push(Number.parseInt(piece, 16));
    }
    return nums;
  };
  const left = parsePart(halves[0]);
  if (!left) return undefined;
  if (halves.length === 1) return left.length === 8 ? left : undefined;
  const right = parsePart(halves[1]);
  if (!right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 100 && b === 100 && c === 100 && d === 200) // Alibaba Cloud metadata
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224;
}

/** Whether an IP address is one a message may not make the workspace reach: this machine, a private or special network. */
export function privateAddress(address: string): boolean {
  const bare = address.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  const family = isIP(bare);
  if (family === 4) {
    const [a, b, c, d] = bare.split(".").map(Number);
    return isPrivateIpv4Octets(a, b, c, d);
  }
  if (family === 6) {
    const g = parseIpv6Groups(bare);
    if (!g) return true;
    // ::/96 covers ::/128 (unspecified), ::1/128 (loopback), and deprecated IPv4-compatible ::a.b.c.d.
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true;
    // ::ffff:0:0/96 (IPv4-mapped IPv6, e.g. ::ffff:169.254.169.254, ::ffff:a9fe:a9fe, 0:0:0:0:0:ffff:7f00:1).
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateIpv4Octets(g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff);
    }
    // ::ffff:0:0:0/96 (IPv4-translated RFC 2765).
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) return true;
    // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (NAT64 local-use).
    if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 0x0001)) return true;
    // 2002::/16 (6to4): inspect embedded IPv4 address in g[1], g[2].
    if (g[0] === 0x2002) return isPrivateIpv4Octets(g[1] >> 8, g[1] & 0xff, g[2] >> 8, g[2] & 0xff);
    // 100::/64 (discard-only).
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // fc00::/7 (unique-local, includes fd00:ec2::254), fe80::/10 (link-local), ff00::/8 (multicast).
    if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00) return true;
    // 2001:db8::/32 (documentation) and 2001:0::/32 (Teredo).
    if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0)) return true;
    return false;
  }
  return true;
}

export interface RemotePicture { type: string; bytes: Uint8Array }
export type RemoteFetch = (address: string) => Promise<RemotePicture>;

/** Fetches one picture as the workspace, refusing what is not a picture, too large, too slow or not on the internet. */
export function remoteFetcher(options: { allowHosts?: () => string[] } = {}): RemoteFetch {
  const allowed = (host: string) => (options.allowHosts?.() ?? testRemoteHosts).includes(host.toLowerCase());
  async function once(address: string, redirects: number): Promise<RemotePicture> {
    let url: URL;
    try { url = new URL(address); } catch { throw new WorkspaceError("invalid_input", "The picture's address is not one."); }
    if (!["http:", "https:"].includes(url.protocol)) throw new WorkspaceError("forbidden", "Only pictures on the web are fetched.");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const open = allowed(host);
    let resolved: { address: string; family: number };
    try {
      resolved = isIP(host) ? { address: host, family: isIP(host) } : await lookup(host);
    } catch {
      throw new WorkspaceError("not_found", `The sender's server ${host} could not be found.`);
    }
    if (!open && privateAddress(resolved.address)) throw new WorkspaceError("forbidden", "The picture is on this machine or a private network, which a message may not make the workspace reach.");
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const made = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
        method: "GET", headers: { "user-agent": REMOTE_USER_AGENT, accept: "image/*" },
        // The connection goes to the address checked above, whatever the name resolves to by then.
        lookup: (_name, lookupOptions, callback) => {
          if ((lookupOptions as { all?: boolean }).all) (callback as unknown as (error: null, addresses: { address: string; family: number }[]) => void)(null, [resolved]);
          else callback(null, resolved.address, resolved.family);
        },
        timeout: REMOTE_PICTURE_MS,
      }, resolve);
      made.on("timeout", () => made.destroy(new Error("timeout")));
      made.on("error", reject);
      made.end();
    }).catch((error: Error) => { throw new WorkspaceError("unavailable", `The sender's server did not give the picture: ${error.message}.`, { retryable: true }); });
    if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
      response.resume();
      if (redirects >= REDIRECTS) throw new WorkspaceError("unavailable", "The sender's server sent the picture elsewhere too many times.");
      return once(new URL(response.headers.location, url).href, redirects + 1);
    }
    const type = String(response.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (response.statusCode !== 200 || !/^image\/(png|gif|jpeg|jpg|webp|bmp)$/.test(type)) {
      response.resume();
      throw new WorkspaceError("not_found", response.statusCode !== 200 ? `The sender's server answered ${response.statusCode}.` : "The sender's server did not answer with a picture.");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    const deadline = setTimeout(() => response.destroy(new Error("timeout")), REMOTE_PICTURE_MS);
    try {
      for await (const chunk of response as AsyncIterable<Buffer>) {
        size += chunk.byteLength;
        if (size > REMOTE_PICTURE_BYTES) { response.destroy(); throw new WorkspaceError("invalid_input", `The picture weighs more than ${REMOTE_PICTURE_BYTES / 1024 / 1024} MB.`); }
        chunks.push(chunk);
      }
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      throw new WorkspaceError("unavailable", `The sender's server did not give the whole picture: ${(error as Error).message}.`, { retryable: true });
    } finally {
      clearTimeout(deadline);
    }
    return { type: type === "image/jpg" ? "image/jpeg" : type, bytes: new Uint8Array(Buffer.concat(chunks)) };
  }
  return (address) => once(address, 0);
}
