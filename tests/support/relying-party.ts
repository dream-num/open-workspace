import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/*
 * A stand-in for one of the company's tools that signs people in with their workspace account (K8): an OpenID Connect
 * relying party, as small as the protocol allows, for tests/sign-in-service.spec.ts. It reads the workspace's
 * discovery document, sends the browser to sign in with PKCE, state and nonce, exchanges the code with its secret, and
 * checks the ID token as Core 1.0 (3.1.3.7) asks: the signature with the published key, the issuer, the audience, the
 * nonce and the expiry. Then it shows what it received, and nothing it did not.
 *
 *   /login            starts signing in
 *   /callback         where the workspace sends the browser back
 *   /logout           signs out at the workspace with the ID token as the hint; /logout?hint=no without it
 *   /signed-out       where the workspace sends the browser back after signing out
 *
 * Everything is kept in memory for the one test run; the secret is the one the test was shown in Admin.
 */

export interface RelyingParty {
  url: string;
  callback: string;
  signedOut: string;
  /** The client id and secret Admin showed when the tool was registered. */
  configure(client: { id: string; secret: string }): void;
  close(): Promise<void>;
}

const escape = (text: string) => text.replace(/[&<>"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;" })[character]!);
const page = (title: string, body = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title></head><body><h1>${escape(title)}</h1>${body}</body></html>`;
const part = (text: string) => JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Record<string, unknown>;

export async function startRelyingParty(issuer: string): Promise<RelyingParty> {
  let client: { id: string; secret: string } | undefined;
  const pending = new Map<string, { verifier: string; nonce: string }>();
  let lastIdToken = "";
  let url = "";
  const discovery = async () => (await (await fetch(`${issuer}/.well-known/openid-configuration`)).json()) as Record<string, string>;

  async function login(response: ServerResponse) {
    const metadata = await discovery();
    const state = randomBytes(16).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    const nonce = randomBytes(16).toString("base64url");
    pending.set(state, { verifier, nonce });
    const address = new URL(metadata.authorization_endpoint);
    address.search = new URLSearchParams({
      response_type: "code", client_id: client!.id, redirect_uri: `${url}/callback`, scope: "openid profile email groups", state, nonce,
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    }).toString();
    response.writeHead(302, { location: address.href }).end();
  }

  async function callback(request: IncomingMessage, response: ServerResponse) {
    const answer = new URL(request.url!, url).searchParams;
    const attempt = pending.get(answer.get("state") ?? "");
    pending.delete(answer.get("state") ?? "");
    if (!attempt) throw new Error("The state is not one this tool sent.");
    if (answer.get("error")) throw new Error(`The workspace answered ${answer.get("error")}.`);
    if (answer.get("iss") !== issuer) throw new Error("The answer names another issuer.");
    const metadata = await discovery();
    const tokens = await (await fetch(metadata.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${encodeURIComponent(client!.id)}:${encodeURIComponent(client!.secret)}`).toString("base64")}` },
      body: new URLSearchParams({ grant_type: "authorization_code", code: answer.get("code") ?? "", redirect_uri: `${url}/callback`, code_verifier: attempt.verifier }),
    })).json() as Record<string, string>;
    if (!tokens.id_token) throw new Error(`No ID token: ${tokens.error ?? "?"}`);
    // The ID token, checked as a relying party must.
    const [head, body, signature] = tokens.id_token.split(".");
    const header = part(head);
    if (header.alg !== "RS256") throw new Error("The ID token is not signed with RS256.");
    const keys = (await (await fetch(metadata.jwks_uri)).json()) as { keys: { kid: string }[] };
    const key = keys.keys.find((entry) => entry.kid === header.kid);
    if (!key || !verify("sha256", Buffer.from(`${head}.${body}`), createPublicKey({ key: key as never, format: "jwk" }), Buffer.from(signature, "base64url"))) {
      throw new Error("The ID token's signature does not verify.");
    }
    const claims = part(body);
    if (claims.iss !== issuer || claims.aud !== client!.id || claims.nonce !== attempt.nonce || Number(claims.exp) * 1000 < Date.now()) throw new Error("The ID token is not for this tool.");
    lastIdToken = tokens.id_token;
    const details = (await (await fetch(metadata.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}` } })).json()) as Record<string, unknown>;
    const shown = Object.fromEntries(Object.entries(details).sort(([left], [right]) => left.localeCompare(right)));
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      .end(page(`Signed in as ${String(claims.name ?? claims.sub)}`, `<pre aria-label="What the tool received">${escape(JSON.stringify(shown, null, 2))}</pre>`));
  }

  async function logout(request: IncomingMessage, response: ServerResponse) {
    const metadata = await discovery();
    const withHint = new URL(request.url!, url).searchParams.get("hint") !== "no";
    const address = new URL(metadata.end_session_endpoint);
    address.search = new URLSearchParams({
      client_id: client!.id, post_logout_redirect_uri: `${url}/signed-out`, state: "bye", ...(withHint && lastIdToken ? { id_token_hint: lastIdToken } : {}),
    }).toString();
    response.writeHead(302, { location: address.href }).end();
  }

  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const route = path === "/login" ? login(response) : path === "/callback" ? callback(request, response) : path === "/logout" ? logout(request, response)
      : Promise.resolve(void response.writeHead(path === "/signed-out" ? 200 : 404, { "content-type": "text/html; charset=utf-8" }).end(page(path === "/signed-out" ? "Signed out of the tool" : "Not found")));
    route.catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(400, { "content-type": "text/html; charset=utf-8" }).end(page("Sign-in failed", `<p>${escape(error instanceof Error ? error.message : String(error))}</p>`));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url, callback: `${url}/callback`, signedOut: `${url}/signed-out`,
    configure(given) { client = given; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
