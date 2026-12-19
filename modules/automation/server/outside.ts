import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { ConnectionOperation } from "@open-workspace/automation-contracts/connections";
import { WorkspaceError } from "@open-workspace/core/errors";
import { webhookHeaders } from "@open-workspace/core/subscription";
import { appendAgentUserAgentFromHeaders } from "@open-workspace/server-core/agents";
import { addressForm, guardedLookup, refusedAddress, retryAfter, sign, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import { RetryLater } from "@open-workspace/server-core/tasks";
import type { Connection } from "./repository.ts";

/*
 * The requests a flow makes through an outside connection (X6; AGF-013). Like a delivery to a subscriber, it is a
 * request the server makes for someone else to an address they chose, so it goes only where deliveries may go
 * (decision 0038, item 7): https, or plain HTTP to this machine for the tests; never a loopback, link-local or
 * reserved address, a private network only where the deployment allows it, the host resolved again for each request
 * and the connection made to the address that was checked. Redirects are not followed. The answer is read up to a
 * megabyte, since it becomes the step's output.
 */

export interface OutsideRequest {
  method: ConnectionOperation["method"];
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  rules: AddressRules;
  signal?: AbortSignal;
}

export interface OutsideAnswer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  /** The answer's body as text, cut at the limit. */
  text: string;
  truncated: boolean;
}

/** Sends one request and answers what came back; throws `Unreachable` when nothing did. */
export type OutsideTransport = (request: OutsideRequest) => Promise<OutsideAnswer>;

/** The service did not answer: it could not be reached, was refused by the address rules, or took too long. */
export class Unreachable extends Error {}
export class OutsideTimeout extends Unreachable {}

/** Check the response envelope only. An error column in an individual record is business data. */
export function failedResponse(data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const result = data as Record<string, unknown>;
  return result.isError === true || result.success === false || result.ok === false || result.failed === true
    || result.status === "error" || result.status === "failed" || !!result.error
    || (Array.isArray(result.errors) && result.errors.length > 0);
}

/** The most of an answer that is read. */
export const ANSWER_LIMIT = 1024 * 1024;

export const send: OutsideTransport = (outgoing) => new Promise((resolve, reject) => {
  let url: URL;
  try {
    url = addressForm(outgoing.url, outgoing.rules);
  } catch (error) {
    reject(new Unreachable(error instanceof Error ? error.message : String(error)));
    return;
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const refused = isIP(host) ? refusedAddress(host, outgoing.rules) : undefined;
  if (refused) { reject(new Unreachable(refused)); return; }
  const slow = () => new OutsideTimeout(`The service did not answer within ${Math.round(outgoing.timeoutMs / 1000)} seconds.`);
  const userAgent = appendAgentUserAgentFromHeaders("OpenWorkspace-Flows/1.0", outgoing.headers);
  const made = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
    // Reusing a pooled socket would skip this request's address check.
    method: outgoing.method, agent: false, lookup: guardedLookup(outgoing.rules), timeout: outgoing.timeoutMs, signal: outgoing.signal,
    headers: { ...outgoing.headers, ...(outgoing.body !== undefined ? { "content-length": String(Buffer.byteLength(outgoing.body)) } : {}), "user-agent": userAgent },
  }, (response: IncomingMessage) => {
    const chunks: Buffer[] = [];
    let read = 0;
    let truncated = false;
    const done = () => {
      clearTimeout(limit);
      resolve({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString("utf8"), truncated });
    };
    response.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const room = ANSWER_LIMIT - read;
      if (chunk.length > room) { chunks.push(chunk.subarray(0, room)); truncated = true; done(); response.destroy(); return; }
      chunks.push(chunk);
      read += chunk.length;
    });
    response.on("end", () => { if (!truncated) done(); });
    response.on("error", () => { if (!truncated) { clearTimeout(limit); reject(new Unreachable("The service's answer was cut off.")); } });
  });
  // However slowly the service answers, the call ends in time.
  const limit = setTimeout(() => made.destroy(slow()), outgoing.timeoutMs);
  made.on("timeout", () => made.destroy(slow()));
  made.on("error", (error: NodeJS.ErrnoException) => {
    clearTimeout(limit);
    reject(error instanceof Unreachable ? error : new Unreachable(error.code && error.code !== "EREFUSEDADDRESS" ? `The service could not be reached (${error.code}).` : error.message));
  });
  made.end(outgoing.body);
});

/** What an answer's body is to a flow: JSON as it is, other text as a string, nothing as null. */
export function answerBody(answer: OutsideAnswer): unknown {
  if (!answer.text) return null;
  const type = String(answer.headers["content-type"] ?? "");
  if (!answer.truncated && (/json/i.test(type) || /^\s*[[{]/.test(answer.text))) {
    try { return JSON.parse(answer.text); } catch { /* not JSON after all: text */ }
  }
  return answer.text;
}

/** The address of an operation: its path under the connection's address, with an object of query parameters for a request without a body. */
export function operationUrl(connection: Pick<Connection, "address">, operation: ConnectionOperation, query?: unknown): string {
  const url = new URL(connection.address.replace(/\/+$/, "") + operation.path);
  if (query && typeof query === "object" && !Array.isArray(query)) {
    for (const [name, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(name, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
  }
  return url.toString();
}

export interface ProofSecrets {
  /** The key or the client secret, opened. */
  secret?: string;
  /** The signing secret, opened. */
  signing: string;
}

export interface Outside {
  /** Calls a connection's operation with its proof, and answers what the service said. */
  call(connection: Connection, operation: ConnectionOperation, secrets: ProofSecrets, request: { id: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal; authorize?(): Promise<void> }): Promise<OutsideAnswer>;
  /** Forgets what is kept for a connection: its token and its pace. */
  forget(connection: string): void;
}

export function createOutside(options: { rules(): Promise<AddressRules>; transport?: OutsideTransport; now?(): number }): Outside {
  const transport = options.transport ?? send;
  const now = options.now ?? Date.now;
  /** OAuth tokens by connection and version, until shortly before they end. */
  const tokens = new Map<string, { key: string; token: string; until: number }>();
  /** When each connection's calls of the last minute started, in this server. */
  const started = new Map<string, number[]>();

  async function token(connection: Connection, secrets: ProofSecrets, signal?: AbortSignal): Promise<string> {
    if (connection.proof.kind !== "oauth") throw new Error("Not an OAuth connection.");
    const key = `${connection.id}:${connection.version}`;
    const kept = tokens.get(connection.id);
    if (kept && kept.key === key && kept.until > now()) return kept.token;
    const form = new URLSearchParams({ grant_type: "client_credentials", client_id: connection.proof.clientId, client_secret: secrets.secret ?? "", ...(connection.proof.scope ? { scope: connection.proof.scope } : {}) });
    let answer: OutsideAnswer;
    try {
      answer = await transport({
        method: "POST", url: connection.proof.tokenUrl, body: form.toString(), timeoutMs: connection.limits.timeoutMs, rules: await options.rules(), signal,
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      });
    } catch (error) {
      throw new RetryLater(`${connection.name}'s sign-in could not be reached: ${error instanceof Error ? error.message : String(error)}`, 30_000, { unavailable: true });
    }
    let granted: { access_token?: unknown; expires_in?: unknown } = {};
    try { granted = JSON.parse(answer.text) as typeof granted; } catch { /* said below */ }
    if (answer.status >= 500) throw new RetryLater(`${connection.name}'s sign-in failed (${answer.status}).`, 30_000, { unavailable: true });
    if (answer.status >= 400 || typeof granted.access_token !== "string" || !granted.access_token) {
      throw new WorkspaceError("not_configured", `${connection.name}'s sign-in refused the client's id and secret (${answer.status}).`, { hint: "An administrator checks the connection's client in Admin › Apps › Connections for flows; then resume the run." });
    }
    const seconds = typeof granted.expires_in === "number" && granted.expires_in > 0 ? granted.expires_in : 300;
    // Asked for again a little before it ends, so that no call carries one that ends on the way.
    tokens.set(connection.id, { key, token: granted.access_token, until: now() + Math.max(1, seconds - 30) * 1000 });
    return granted.access_token;
  }

  return {
    forget(connection) { tokens.delete(connection); started.delete(connection); },
    async call(connection, operation, secrets, request) {
      const pace = connection.limits.callsPerMinute;
      if (pace) {
        const at = now();
        const recent = (started.get(connection.id) ?? []).filter((time) => time > at - 60_000);
        if (recent.length >= pace) {
          started.set(connection.id, recent);
          throw new RetryLater(`${connection.name} takes ${pace} calls a minute, and that many were made.`, Math.max(1000, recent[0] + 60_000 - at));
        }
        started.set(connection.id, [...recent, at]);
      }
      const bodyless = operation.method === "GET" || operation.method === "DELETE";
      const body = bodyless || request.body === undefined ? undefined : JSON.stringify(request.body);
      const headers: Record<string, string> = { accept: "application/json", "idempotency-key": request.id, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...request.headers };
      const { proof } = connection;
      if (proof.kind === "key") {
        if (!secrets.secret) throw new WorkspaceError("not_configured", `${connection.name} has no key kept.`, { hint: "An administrator gives the connection its key in Admin › Apps › Connections for flows; then resume the run." });
        const header = (proof.header ?? "authorization").toLowerCase();
        headers[header] = header === "authorization" ? `Bearer ${secrets.secret}` : secrets.secret;
      } else if (proof.kind === "oauth") {
        headers.authorization = `Bearer ${await token(connection, secrets, request.signal)}`;
      } else {
        // Signed as deliveries are: the id, the time and the HMAC-SHA256 of both and the body (Standard Webhooks).
        const timestamp = Math.floor(now() / 1000);
        headers[webhookHeaders.id] = request.id;
        headers[webhookHeaders.timestamp] = String(timestamp);
        headers[webhookHeaders.signature] = sign(secrets.signing, request.id, timestamp, body ?? "");
      }
      // Obtaining an OAuth token can queue or wait. Recheck the selected grant directly before sending its query.
      const rules = await options.rules();
      await request.authorize?.();
      let answer: OutsideAnswer;
      try {
        answer = await transport({
          method: operation.method, url: operationUrl(connection, operation, bodyless ? request.body : undefined), headers, ...(body !== undefined ? { body } : {}),
          timeoutMs: connection.limits.timeoutMs, rules, ...(request.signal ? { signal: request.signal } : {}),
        });
      } catch (error) {
        throw new RetryLater(`${connection.name} did not answer: ${error instanceof Error ? error.message : String(error)}`, 30_000, { unavailable: true });
      }
      // A token the service no longer takes is asked for again at the next call.
      if (answer.status === 401 && proof.kind === "oauth") tokens.delete(connection.id);
      return answer;
    },
  };
}

/** Turns an answer that is not a success into the refusal the step stops with, or the wait before it is tried again. */
export function refusalOf(connection: Pick<Connection, "name">, operation: Pick<ConnectionOperation, "name">, answer: OutsideAnswer): Error | undefined {
  const { status } = answer;
  if (status >= 200 && status < 300) return undefined;
  if (status === 401 || status === 403) {
    return new WorkspaceError("not_configured", `${connection.name} refused the workspace's proof (${status}).`, { hint: "An administrator checks the connection's proof in Admin › Apps › Connections for flows; then resume the run." });
  }
  if (status === 408 || status === 429 || status >= 500) {
    const header = answer.headers["retry-after"];
    const wait = retryAfter(Array.isArray(header) ? header[0] : header);
    return new RetryLater(status === 429 ? `${connection.name} asked to be left alone for a while (429).` : `${connection.name} failed (${status}).`,
      Math.min(Math.max(wait ?? 30_000, 1000), 24 * 60 * 60 * 1000), { unavailable: status >= 500 });
  }
  if (status >= 300 && status < 400) {
    return new WorkspaceError("precondition_failed", `${connection.name} answered ${operation.name} with a redirect (${status}), which a flow does not follow.`, { hint: "An administrator corrects the connection's address or the operation's path in Admin › Apps › Connections for flows." });
  }
  return new WorkspaceError("invalid_input", `${connection.name} did not accept ${operation.name} (${status}).`, { hint: "Check what the step sends against what the service expects, then run it again." });
}
