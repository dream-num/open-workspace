import { createHash, randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { routes } from "@open-workspace/core/api";
import type { AccountsRepository } from "@open-workspace/identity-server/repository";
import type { Config } from "@open-workspace/server-core/config";
import { cookie } from "@open-workspace/server-core/cookies";
import { LOCAL_USER } from "@open-workspace/server-core/identity";
import { SettingError } from "@open-workspace/server-core/module";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const issuer = "urn:open-workspace:local-installation";
const kind = "installation-console";
const linkLife = 10 * 60 * 1000;
const sessionLife = 30 * 24 * 60 * 60 * 1000;
const loopback = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "::ffff:127.0.0.1"]);
// An external identity provider cannot verify this as an email address.
const installationAdministrator = "local installation administrator";

const script = `const form = document.querySelector("form");
const output = document.querySelector("p[role]");
const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
if (!token) { form.hidden = true; output.textContent = "Open the link printed by open-workspace start --login-link on this machine."; }
form.addEventListener("submit", async event => {
  event.preventDefault();
  form.querySelector("button").disabled = true;
  try {
    const result = await fetch(location.pathname, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
    if (!result.ok) throw new Error();
    location.replace("/");
  } catch { output.textContent = "This sign-in link could not be used. Request a new link on the server."; }
});`;
const csp = "default-src 'none'; script-src 'sha256-" + createHash("sha256").update(script).digest("base64") + "'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

export async function installationSignIn(config: Config, repository: AccountsRepository, installation?: { loginLink: boolean }) {
  const host = config.host === "::1" ? "[::1]" : config.host;
  const status = await repository.atomically(async store => {
    const owner = await store.userOf(issuer, LOCAL_USER);
    const administrators = await store.administrators();
    const reserved = administrators.some(entry => entry.email === installationAdministrator);
    if (!owner && (await store.countSignedIn() || administrators.some(entry => entry.email !== installationAdministrator))) {
      throw new SettingError("This database already has accounts. Start with the original deployment authentication settings.");
    }
    if (!owner && !reserved && (!installation || await store.hasUser(LOCAL_USER))) {
      // The source API commits its original local user under the same lock as an installed first-admin reservation.
      // A standalone worker neither accepts HTTP nor chooses an anonymous mode on behalf of an empty deployment.
      if (config.worker !== "only") await store.putUser({ id: LOCAL_USER, name: "Local user" }, Date.now());
      return;
    }
    const page = new URL(config.url ?? "http://" + host + ":" + config.port);
    if (!loopback.has(host) || !loopback.has(page.hostname) || !["http:", "https:"].includes(page.protocol)) {
      throw new SettingError("First installation sign-in requires a loopback address. Configure OIDC for a shared installation.");
    }
    // Keep the pending mode in the accounts store before any process can treat this database as a legacy local deployment.
    if (!reserved && !owner) await store.addAdministrator(installationAdministrator, Date.now());
    return { page, owner };
  });
  if (!status) return;
  const { page, owner } = status;
  const name = (page.protocol === "https:" ? "__Host-" : "") + "ow_installation";
  const sessionId = (token: string) => digest(kind + ":" + token);
  const canIssue = installation && config.worker !== "only" && (!owner || installation.loginLink);
  const token = canIssue ? randomBytes(32).toString("base64url") : undefined;
  if (token) {
    const now = Date.now();
    await repository.sweep(now, now - linkLife);
    await repository.putAttempt({ state: digest(token), method: kind, memo: owner ? "login" : "first", returnTo: "", createdAt: now });
  }
  return {
    sessions: { origin: page.origin, cookie: name, sessionId },
    note: token && (owner ? "Local administrator sign-in: " : "Set up the first administrator: ") + page.origin + routes.installationSignIn + "#" + token,
    serve(app: FastifyInstance) {
      app.get(routes.installationSignIn, async (_request, reply) => reply.header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer").header("Content-Security-Policy", csp).type("text/html")
        .send('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Open Workspace sign-in</title><main><h1>Open Workspace</h1><form><button>Sign in as the installation administrator</button></form><p role="status"></p></main><script>' + script + '</script></html>'));
      app.post<{ Body: { token: string } }>(routes.installationSignIn, {
        schema: { body: { type: "object", additionalProperties: false, required: ["token"], properties: { token: { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" } } } },
      }, async (request, reply) => {
        reply.header("Cache-Control", "no-store");
        if (!loopback.has(request.raw.socket.remoteAddress ?? "") || request.headers.origin !== page.origin || request.headers.host !== page.host) return reply.code(403).send();
        const now = Date.now(), value = randomBytes(32).toString("base64url");
        const accepted = await repository.atomically(async store => {
          const attempt = await store.takeAttempt(digest(request.body.token));
          if (!attempt || attempt.method !== kind || now - attempt.createdAt > linkLife) return false;
          const known = await store.userOf(issuer, LOCAL_USER);
          if (attempt.memo === "first") {
            if (known || (await store.administrators()).some(entry => entry.email !== installationAdministrator || entry.userId) || await store.countSignedIn()) return false;
            await store.putUser({ id: LOCAL_USER, name: "Installation administrator" }, now);
            await store.link(issuer, LOCAL_USER, LOCAL_USER);
            await store.claimAdministrator(installationAdministrator, LOCAL_USER);
          } else if (!known || !await store.isAdministrator(known.id)) return false;
          await store.putSession(sessionId(value), LOCAL_USER, now, now + sessionLife);
          return true;
        });
        if (!accepted) return reply.code(410).send();
        return reply.header("Set-Cookie", cookie(name, value, { seconds: sessionLife / 1000, secure: page.protocol === "https:" })).code(204).send();
      });
    },
  };
}
