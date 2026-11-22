import { WorkspaceError } from "@open-workspace/core/errors";
import { CredentialRefused } from "./provider.ts";

/*
 * A JMAP client (RFC 8620, RFC 8621): the session, method calls with back-references, and blobs up and down. One per
 * call of the service: it signs in with the credential it is handed and keeps nothing after. Errors become the
 * workspace's refusals: a refused credential is `CredentialRefused`, a server out of reach `unavailable`.
 */

export const CORE = "urn:ietf:params:jmap:core";
export const MAIL = "urn:ietf:params:jmap:mail";
export const SUBMISSION = "urn:ietf:params:jmap:submission";
export const PRINCIPALS = "urn:ietf:params:jmap:principals";
/** Stalwart's management objects, `x:Domain`, `x:Account` and the rest, over the same endpoint. */
export const STALWART = "urn:stalwart:jmap";

export interface Session {
  apiUrl: string;
  downloadUrl: string;
  uploadUrl: string;
  primaryAccounts: Record<string, string>;
  accounts: Record<string, { name: string; isPersonal?: boolean }>;
  capabilities: Record<string, unknown>;
  username?: string;
}

export type Invocation = [string, Record<string, unknown>, string];

export interface JmapOptions {
  /** The JMAP server's base address: `/.well-known/jmap` is asked there. */
  address: string;
  login: string;
  secret: string;
  /** How long one request may take before it counts as out of reach. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export class JmapMethodError extends Error {
  readonly type: string;
  constructor(type: string, description?: string) {
    super(description ? `${type}: ${description}` : type);
    this.type = type;
  }
}

const authorization = (login: string, secret: string) => `Basic ${Buffer.from(`${login}:${secret}`).toString("base64")}`;

export function jmapClient(options: JmapOptions) {
  const fetcher = options.fetch ?? fetch;
  const timeout = options.timeoutMs ?? 20_000;
  let session: Session | undefined;

  async function request(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const limit = AbortSignal.timeout(timeout);
    let response: Response;
    try {
      response = await fetcher(url, {
        ...init, signal: signal ? AbortSignal.any([signal, limit]) : limit,
        headers: { Authorization: authorization(options.login, options.secret), ...(init.headers as Record<string, string> ?? {}) },
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new WorkspaceError("unavailable", `The mail server at ${new URL(url).host} does not answer: ${(error as Error).message}.`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new CredentialRefused(`The mail server refused the credential of ${options.login}. An administrator connects it again, or the person binds the mailbox again.`);
    }
    if (response.status >= 500) throw new WorkspaceError("unavailable", `The mail server answered ${response.status}.`);
    return response;
  }

  /** The session, read once per client. */
  async function sessionOf(): Promise<Session> {
    if (session) return session;
    const response = await request(new URL("/.well-known/jmap", options.address).toString(), { redirect: "follow" });
    if (!response.ok) throw new WorkspaceError("unavailable", `The mail server at ${options.address} has no JMAP session (${response.status}).`);
    const body = await response.json() as Session;
    // Addresses in the session may be relative to the server, or name the host it believes it has.
    // Templates keep their braces: a URL object would encode them, and `{blobId}` would no longer be found.
    const absolute = (address: string) => (/^https?:\/\//i.test(address) ? address : `${new URL(options.address).origin}${address.startsWith("/") ? "" : "/"}${address}`);
    session = { ...body, apiUrl: absolute(body.apiUrl), downloadUrl: absolute(body.downloadUrl), uploadUrl: absolute(body.uploadUrl) };
    return session;
  }

  /** The account a capability is used with: the session's primary one for it. */
  async function accountFor(capability = MAIL) {
    const current = await sessionOf();
    const id = current.primaryAccounts[capability] ?? current.primaryAccounts[MAIL] ?? Object.keys(current.accounts)[0];
    if (!id) throw new WorkspaceError("unavailable", "The mail server's session names no account.");
    return id;
  }

  /** Runs method calls in one request and answers their responses in order; a method's error is thrown. */
  async function call(calls: Invocation[], using: string[] = [CORE, MAIL], signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    const current = await sessionOf();
    const response = await request(current.apiUrl, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ using, methodCalls: calls }),
    }, signal);
    if (!response.ok) {
      const problem = await response.json().catch(() => ({})) as { type?: string; detail?: string };
      throw new WorkspaceError("unavailable", `The mail server refused the request: ${problem.detail ?? problem.type ?? response.status}.`);
    }
    const body = await response.json() as { methodResponses: Invocation[] };
    return body.methodResponses.map(([name, args]) => {
      if (name === "error") throw new JmapMethodError(String(args.type), args.description as string | undefined);
      return args;
    });
  }

  async function download(blobId: string, name = "file", type = "application/octet-stream") {
    const current = await sessionOf();
    const accountId = await accountFor();
    const url = current.downloadUrl.replace("{accountId}", encodeURIComponent(accountId)).replace("{blobId}", encodeURIComponent(blobId))
      .replace("{name}", encodeURIComponent(name)).replace("{type}", encodeURIComponent(type));
    const response = await request(url);
    if (response.status === 404) throw new WorkspaceError("not_found", "The mail server has no such attachment.");
    if (!response.ok) throw new WorkspaceError("unavailable", `The mail server answered ${response.status} for an attachment.`);
    return { bytes: new Uint8Array(await response.arrayBuffer()), type: response.headers.get("content-type") ?? type };
  }

  async function upload(bytes: Uint8Array, type: string) {
    const current = await sessionOf();
    const accountId = await accountFor();
    const response = await request(current.uploadUrl.replace("{accountId}", encodeURIComponent(accountId)), {
      method: "POST", headers: { "Content-Type": type || "application/octet-stream" }, body: new Blob([bytes as Uint8Array<ArrayBuffer>]),
    });
    if (!response.ok) throw new WorkspaceError("unavailable", `The mail server refused the upload (${response.status}).`);
    return await response.json() as { blobId: string; type: string; size: number };
  }

  return { session: sessionOf, accountFor, call, download, upload };
}

export type JmapClient = ReturnType<typeof jmapClient>;
