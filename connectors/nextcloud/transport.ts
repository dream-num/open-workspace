import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { WorkspaceError } from "@open-workspace/core/errors";
import { addressForm, guardedLookup, refusedAddress, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";

/*
 * The requests the workspace makes to a Nextcloud server (W11). The address is one an organization's administrator
 * chose and the request carries a person's sign-in there, so it is made as every request to an address someone
 * chose is made (decision 0038, item 7; platform/server-core/src/subscriptions/webhooks.ts):
 *
 *  - https only, or plain HTTP to this machine while the server runs for the tests; no user name or password in
 *    the address;
 *  - never to a loopback, link-local, multicast or reserved address, and to a private network only where the
 *    deployment allows it; the host is resolved again for each request, through a lookup that refuses a name any
 *    of whose addresses may not be reached, and the connection goes to the address that was checked, so a name that
 *    changes its answer between the check and the request gains nothing;
 *  - a redirect is never followed: the sign-in goes to the address it was bound to and nowhere a server points;
 *  - an answer is read up to a stated limit. A description (XML or JSON) larger than its limit is refused whole,
 *    since half a list of permissions is not a list; a file's bytes larger than theirs end the transfer with the
 *    reason;
 *  - every request ends in time, however slowly the other side answers.
 */

/** The most of a description that is read: a folder's listing, a file's properties, the shares of a file. */
export const DESCRIPTION_LIMIT = 4 * 1024 * 1024;
/** How long a request may wait for its answer to start, and a transfer for its next bytes. */
export const ANSWER_TIMEOUT = 30_000;

export interface Outgoing {
  method: "GET" | "PROPFIND";
  url: string;
  headers: Record<string, string>;
  body?: string;
  rules: AddressRules;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface Incoming {
  status: number;
  headers: IncomingHttpHeaders;
  /** The answer's body, not read yet. Whoever takes the answer reads it or calls `drop`. */
  body: IncomingMessage;
  drop(): void;
}

/** Sends one request and answers with what came back, its body unread. */
export type Transport = (outgoing: Outgoing) => Promise<Incoming>;

/** The server did not answer in a way that can be used: out of reach, refused by the address rules, too slow, cut off. */
const unreachable = (message: string) => new WorkspaceError("unavailable", message, { retryable: true });

export const send: Transport = (outgoing) => new Promise((resolve, reject) => {
  let url: URL;
  try {
    url = addressForm(outgoing.url, outgoing.rules);
  } catch (error) {
    reject(error);
    return;
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const refused = isIP(host) ? refusedAddress(host, outgoing.rules) : undefined;
  if (refused) { reject(new WorkspaceError("not_configured", `Nextcloud's address cannot be used: ${refused}`)); return; }
  const timeoutMs = outgoing.timeoutMs ?? ANSWER_TIMEOUT;
  const slow = () => unreachable(`Nextcloud did not answer within ${Math.round(timeoutMs / 1000)} seconds.`);
  const made = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
    method: outgoing.method, lookup: guardedLookup(outgoing.rules), timeout: timeoutMs, signal: outgoing.signal,
    headers: { ...outgoing.headers, ...(outgoing.body !== undefined ? { "content-length": String(Buffer.byteLength(outgoing.body)) } : {}), "user-agent": "OpenWorkspace-Nextcloud/1.0" },
  }, (response) => {
    clearTimeout(waiting);
    // From here the socket's own timeout ends a transfer that stops moving.
    resolve({ status: response.statusCode ?? 0, headers: response.headers, body: response, drop: () => { response.destroy(); } });
  });
  // The answer must start in time whatever the socket is doing.
  const waiting = setTimeout(() => made.destroy(slow()), timeoutMs);
  made.on("timeout", () => made.destroy(slow()));
  made.on("error", (error: NodeJS.ErrnoException) => {
    clearTimeout(waiting);
    if (error instanceof WorkspaceError) reject(error);
    else if (error.code === "EREFUSEDADDRESS") reject(new WorkspaceError("not_configured", `Nextcloud's address cannot be used: ${error.message}`));
    else if (error.name === "AbortError") reject(unreachable("The request to Nextcloud was given up."));
    // The reason is the system's code alone: an error's own text may repeat the address or what was sent.
    else reject(unreachable(`Nextcloud could not be reached${error.code ? ` (${error.code})` : ""}.`));
  });
  made.end(outgoing.body);
});

/** A description's whole text, or a refusal when it is larger than `limit`. */
export async function textOf(incoming: Incoming, limit = DESCRIPTION_LIMIT): Promise<string> {
  const announced = Number(incoming.headers["content-length"]);
  const tooLarge = () => new WorkspaceError("unavailable", `Nextcloud's answer is larger than ${Math.round(limit / 1024 / 1024)} MB, the most that is read of a description.`);
  if (Number.isFinite(announced) && announced > limit) { incoming.drop(); throw tooLarge(); }
  const chunks: Buffer[] = [];
  let read = 0;
  try {
    for await (const chunk of incoming.body as AsyncIterable<Buffer>) {
      read += chunk.length;
      if (read > limit) throw tooLarge();
      chunks.push(chunk);
    }
  } catch (error) {
    incoming.drop();
    throw error instanceof WorkspaceError ? error : unreachable("Nextcloud's answer was cut off.");
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A file's bytes as they arrive, ending with a refusal once more than `limit` came. */
export async function* bytesOf(incoming: Incoming, limit: number, name: string): AsyncGenerator<Uint8Array> {
  let read = 0;
  try {
    for await (const chunk of incoming.body as AsyncIterable<Buffer>) {
      read += chunk.length;
      if (read > limit) throw new WorkspaceError("invalid_input", `${name} is larger than ${Math.floor(limit / 1024 / 1024)} MB, the largest file this workspace opens.`);
      yield chunk;
    }
  } catch (error) {
    throw error instanceof WorkspaceError ? error : unreachable(`${name} stopped arriving from Nextcloud.`);
  } finally {
    incoming.drop();
  }
}
