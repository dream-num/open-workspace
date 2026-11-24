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

/** Whether an IP address is one a message may not make the workspace reach: this machine, a private or special network. */
export function privateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  const lower = address.toLowerCase();
  if (lower.startsWith("::ffff:")) return privateAddress(lower.slice(7));
  return lower === "::" || lower === "::1" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith("ff") || lower.startsWith("64:ff9b:") || lower.startsWith("2001:db8");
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
