// A stand-in OpenID Connect provider for the end-to-end tests: what a company directory is to a real
// workspace. It knows five people and asks which of them is signing in instead of asking for a password.
// It speaks enough of the protocol for the authorization code flow with PKCE, and it is strict about what it
// is sent, so a workspace that passes here has sent the right things. It is not for any other use.
import { createHash, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";

const port = Number(process.env.PORT ?? 3011);
const issuer = `http://127.0.0.1:${port}`;
const client = { id: process.env.CLIENT_ID ?? "workspace", secret: process.env.CLIENT_SECRET ?? "only-for-tests" };
const people = {
  ada: { sub: "ada", name: "Ada Lovelace", email: "ada@example.com", email_verified: true },
  grace: { sub: "grace", name: "Grace Hopper", email: "grace@example.com", email_verified: true },
  // The deployment's administrator in tests/organizations.spec.ts, named by `pnpm admin:first` before the server starts.
  hedy: { sub: "hedy", name: "Hedy Lamarr", email: "hedy@example.com", email_verified: true },
  // Someone who is in no organization until one invites her.
  katherine: { sub: "katherine", name: "Katherine Johnson", email: "katherine@example.com", email_verified: true },
  // Signs in here, and is outside the domains the test workspace admits.
  mallory: { sub: "mallory", name: "Mallory Outside", email: "mallory@elsewhere.test", email_verified: true },
};

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const kid = "test-key";
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
function sign(claims) {
  const data = `${encode({ alg: "RS256", typ: "JWT", kid })}.${encode(claims)}`;
  return `${data}.${createSign("RSA-SHA256").update(data).sign(privateKey, "base64url")}`;
}

/** Codes handed to the browser and not exchanged yet. */
const codes = new Map();
const tokens = new Map();

const json = (response, status, body) =>
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
const escape = (value) => String(value).replace(/[&<>"]/g, (mark) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[mark]);
async function form(request) {
  let body = "";
  for await (const chunk of request) body += chunk;
  return new URLSearchParams(body);
}

createServer(async (request, response) => {
  const url = new URL(request.url, issuer);
  if (url.pathname === "/.well-known/openid-configuration") {
    return json(response, 200, {
      issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
      userinfo_endpoint: `${issuer}/userinfo`, response_types_supported: ["code"], subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"], scopes_supported: ["openid", "profile", "email"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"], code_challenge_methods_supported: ["S256"],
    });
  }
  if (url.pathname === "/jwks") return json(response, 200, { keys: [{ ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" }] });

  if (url.pathname === "/authorize") {
    const ask = Object.fromEntries(url.searchParams);
    const wrong = ask.client_id !== client.id ? "client_id" : ask.response_type !== "code" ? "response_type"
      : !ask.redirect_uri ? "redirect_uri" : !String(ask.scope).split(" ").includes("openid") ? "scope"
      : !ask.state ? "state" : !ask.nonce ? "nonce" : ask.code_challenge_method !== "S256" || !ask.code_challenge ? "code_challenge" : "";
    if (wrong) return response.writeHead(400, { "Content-Type": "text/plain" }).end(`The request is missing or has a wrong ${wrong}.`);
    const back = (extra) => {
      const to = new URL(ask.redirect_uri);
      for (const [key, value] of Object.entries({ ...extra, state: ask.state })) to.searchParams.set(key, value);
      return to.href;
    };
    const links = Object.entries(people).map(([id, person]) => {
      const code = randomBytes(16).toString("base64url");
      codes.set(code, { person: id, nonce: ask.nonce, challenge: ask.code_challenge, redirect: ask.redirect_uri });
      return `<li><a href="${escape(back({ code }))}">${escape(person.name)}</a> <small>${escape(person.email)}</small></li>`;
    });
    return response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }).end(
      `<!doctype html><title>Test sign-in</title><h1>Who is signing in?</h1><ul>${links.join("")}</ul>` +
      `<p><a href="${escape(back({ error: "access_denied" }))}">Cancel</a></p>`);
  }

  if (url.pathname === "/token" && request.method === "POST") {
    const sent = await form(request);
    const basic = /^Basic (.+)$/.exec(request.headers.authorization ?? "");
    const [id, secret] = basic
      ? Buffer.from(basic[1], "base64").toString().split(":").map(decodeURIComponent)
      : [sent.get("client_id"), sent.get("client_secret")];
    if (id !== client.id || secret !== client.secret) return json(response, 401, { error: "invalid_client" });
    const code = codes.get(sent.get("code"));
    codes.delete(sent.get("code"));
    const verifier = sent.get("code_verifier") ?? "";
    if (sent.get("grant_type") !== "authorization_code" || !code || code.redirect !== sent.get("redirect_uri")
      || createHash("sha256").update(verifier).digest("base64url") !== code.challenge) {
      return json(response, 400, { error: "invalid_grant" });
    }
    const now = Math.floor(Date.now() / 1000);
    const access = randomBytes(16).toString("base64url");
    tokens.set(access, code.person);
    return json(response, 200, {
      access_token: access, token_type: "Bearer", expires_in: 300,
      id_token: sign({ iss: issuer, aud: client.id, iat: now, exp: now + 300, nonce: code.nonce, ...people[code.person] }),
    });
  }

  if (url.pathname === "/userinfo") {
    const person = tokens.get(/^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1]);
    return person ? json(response, 200, people[person]) : json(response, 401, { error: "invalid_token" });
  }
  // Browsers ask for this of every site they open.
  if (url.pathname === "/favicon.ico") return response.writeHead(204).end();
  return response.writeHead(404).end();
}).listen(port, "127.0.0.1", () => console.info(`Test OpenID Connect provider at ${issuer}`));
