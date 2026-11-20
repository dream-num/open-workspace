import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { routes, SIGN_IN_ERROR, type SignInError, type User } from "@open-workspace/core/api";
import type { Config } from "@open-workspace/server-core/config";
import { cookie, readCookie } from "@open-workspace/server-core/cookies";
import { IDENTITY, LOCAL_USER, type Identity } from "@open-workspace/server-core/identity";
import { SettingError, type RunningModule, type ServerContext, type ServerModule } from "@open-workspace/server-core/module";
import { oidcProvider } from "./oidc.ts";
import type { SignInProvider } from "./provider.ts";
import { ACCOUNTS_REPOSITORY, type AccountsRepository, type ExternalIdentity } from "./repository.ts";

/*
 * Accounts: who the people of a shared workspace are, and the sessions that say a browser is one of them.
 *
 * Signing in goes away and comes back. The browser is sent to a provider with an attempt remembered here,
 * the provider sends it back with an answer, and when the answer checks out the person gets a session: a
 * random token in a cookie, of which the database keeps only the hash. From then on `identify` reads that
 * cookie for every route, tool and collaboration call alike.
 *
 * A person is known by the pair their provider gives, issuer and subject. The name, address and picture are
 * taken from the provider at every sign-in, so a change there shows here.
 */

const SESSION_LIFE = 30 * 24 * 60 * 60 * 1000;
/** How long someone may take at the provider before the attempt is forgotten. */
const ATTEMPT_LIFE = 10 * 60 * 1000;

const planned = ["password", "oauth2", "saml"];
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

/** Why a sign-in that the provider accepted does not become a session. */
class Refused extends Error {
  readonly reason: SignInError;
  constructor(reason: SignInError) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * Accounts as a module: it needs the store of accounts and provides who is asking. The server entry loads it
 * when WORKSPACE_AUTH asks for accounts, and binds the local person otherwise.
 */
export const identity: ServerModule = {
  manifest: { id: "identity", version: "0.1.0", platform: 1, requires: [ACCOUNTS_REPOSITORY], provides: [IDENTITY] },
  start(context, services) {
    const signIn = accounts(context.config, services.get(ACCOUNTS_REPOSITORY));
    services.provide(IDENTITY, signIn.identity);
    return signIn.serve(context);
  },
};

/**
 * The identity of a workspace with accounts, and its sign-in routes. It throws, with words for the person who
 * started the server, when the settings do not add up to a way of signing in.
 */
export function accounts(config: Config, repository: AccountsRepository): { identity: Identity; serve(context: ServerContext): RunningModule } {
  if (config.auth !== "oidc") {
    throw new SettingError(planned.includes(config.auth)
      ? `WORKSPACE_AUTH=${config.auth}: signing in with ${config.auth} is planned and not built yet. Use "local" or "oidc".`
      : `WORKSPACE_AUTH=${config.auth} is not a way of signing in. Use "local" or "oidc".`);
  }
  if (!config.url || !URL.canParse(config.url)) {
    throw new SettingError("WORKSPACE_AUTH=oidc needs WORKSPACE_URL, the address people open the workspace at, such as http://localhost:5173.");
  }
  const { issuer, clientId, clientSecret, name, domains } = config.oidc;
  if (!issuer || !URL.canParse(issuer) || !clientId) {
    throw new SettingError("WORKSPACE_AUTH=oidc needs WORKSPACE_OIDC_ISSUER, the provider's address, and WORKSPACE_OIDC_CLIENT_ID, the id it gave this workspace.");
  }
  const page = new URL(config.url);
  const providers: SignInProvider[] = [oidcProvider({ issuer, clientId, clientSecret, name })];

  // Over HTTPS the names carry `__Host-`: the browser then takes such a cookie only from this very host, so a
  // neighboring site cannot plant one.
  const secure = page.protocol === "https:";
  const sessionCookie = secure ? "__Host-ow_session" : "ow_session";
  const attemptCookie = secure ? "__Host-ow_sign_in" : "ow_sign_in";

  /**
   * A browser names the page a request comes from when that matters. A session is the person's only for
   * requests their own workspace page makes: a page elsewhere that reaches for it is nobody.
   */
  const foreign = (request: IncomingMessage) => Boolean(request.headers.origin && request.headers.origin !== page.origin);
  /** The page, at the address a person was on, or with the reason signing in did not work. */
  function pageAt(returnTo: string, error?: SignInError) {
    const address = new URL(page);
    if (error) address.searchParams.set(SIGN_IN_ERROR, error);
    address.hash = returnTo;
    return address.href;
  }
  // Only an address inside the page is taken, so signing in cannot be made to end on another site.
  const inside = (value: unknown) => typeof value === "string" && value.length < 512 && /^#\/[\w\-./~%]*$/.test(value) ? value : "";

  /** Lets a person in: finds their account or opens one. */
  async function admit(who: ExternalIdentity, now: number): Promise<User> {
    if (domains.length) {
      const domain = who.emailVerified ? who.email?.split("@").pop()?.toLowerCase() : undefined;
      if (!domain || !domains.includes(domain)) throw new Refused("not-allowed");
    }
    return repository.atomically(async (store) => {
      const known = await store.userOf(who.issuer, who.subject);
      // The first account takes over the local person's id, and with it the files of the workspace as it
      // was before it had accounts.
      const id = known?.id ?? (await store.countUsers() ? randomUUID() : LOCAL_USER);
      const user: User = { id, name: who.name, email: who.email, picture: who.picture };
      await store.putUser(user, now);
      if (!known) await store.link(who.issuer, who.subject, id);
      // An administrator named by address becomes this person once they sign in with it, verified.
      if (who.emailVerified && who.email) await store.claimAdministrator(who.email, id);
      return user;
    });
  }

  const identity: Identity = {
    async identify(request) {
      if (!request || foreign(request)) return undefined;
      const token = readCookie(request.headers.cookie, sessionCookie);
      const user = token ? await repository.sessionUser(hash(token), Date.now()) : undefined;
      if (!user) return undefined;
      // The deployment's administrators administer it as well (ENV-05).
      return { user, kind: "person", scopes: await repository.isAdministrator(user.id) ? ["read", "write", "admin"] : ["read", "write"] };
    },
    methods: () => providers.map(({ id, kind, name }) => ({ id, kind, name, start: routes.signIn(id) })),
  };

  const signIn = {
    serve({ app }: ServerContext): RunningModule {
      const method = { type: "object", properties: { method: { type: "string" } }, required: ["method"] } as const;
      const provider = (id: string) => providers.find((entry) => entry.id === id);

      app.get<{ Params: { method: string }; Querystring: { return?: string } }>(routes.signIn(":method"), {
        schema: {
          summary: "Start signing in",
          description: "Sends the browser to the provider. `return` is the page address to end on, as `#/…`.",
          tags: ["identity"], params: method, querystring: { type: "object", properties: { return: { type: "string" } } },
        },
      }, async (request, reply) => {
        const way = provider(request.params.method);
        if (!way) return reply.code(404).send({ message: "There is no such way of signing in." });
        const returnTo = inside(request.query.return);
        reply.header("Cache-Control", "no-store");
        try {
          const now = Date.now();
          const { url, state, memo } = await way.begin(page.origin + routes.signInReturn(way.id));
          await repository.sweep(now, now - ATTEMPT_LIFE);
          await repository.putAttempt({ state, method: way.id, memo, returnTo, createdAt: now });
          // The cookie ties the attempt to this browser: an answer that arrives in another one is not taken.
          return reply.header("Set-Cookie", cookie(attemptCookie, state, { seconds: ATTEMPT_LIFE / 1000, secure })).redirect(url);
        } catch (error) {
          console.warn(`Signing in with ${way.id} could not start: ${error instanceof Error ? error.message : String(error)}`);
          return reply.redirect(pageAt(returnTo, "failed"));
        }
      });

      app.get<{ Params: { method: string } }>(routes.signInReturn(":method"), {
        schema: { summary: "Finish signing in", description: "Where the provider sends the browser back to. Answers with a redirect to the page.", tags: ["identity"], params: method },
      }, async (request, reply) => {
        const way = provider(request.params.method);
        if (!way) return reply.code(404).send({ message: "There is no such way of signing in." });
        const now = Date.now();
        // The address as the provider was given it, whatever stands between the browser and this server.
        const answer = new URL(request.url, page.origin);
        const state = readCookie(request.headers.cookie, attemptCookie);
        const attempt = state && answer.searchParams.get("state") === state ? await repository.takeAttempt(state) : undefined;
        const forget = cookie(attemptCookie, "", { seconds: 0, secure });
        reply.header("Cache-Control", "no-store");
        if (!state || !attempt || attempt.method !== way.id || now - attempt.createdAt > ATTEMPT_LIFE) {
          return reply.header("Set-Cookie", forget).redirect(pageAt("", "failed"));
        }
        try {
          if (answer.searchParams.get("error") === "access_denied") throw new Refused("denied");
          const user = await admit(await way.complete(answer, state, attempt.memo), now);
          const token = randomBytes(32).toString("base64url");
          await repository.putSession(hash(token), user.id, now, now + SESSION_LIFE);
          return reply.header("Set-Cookie", [forget, cookie(sessionCookie, token, { seconds: SESSION_LIFE / 1000, secure })])
            .redirect(pageAt(attempt.returnTo));
        } catch (error) {
          if (!(error instanceof Refused)) console.warn(`Signing in with ${way.id} failed: ${error instanceof Error ? error.message : String(error)}`);
          return reply.header("Set-Cookie", forget).redirect(pageAt(attempt.returnTo, error instanceof Refused ? error.reason : "failed"));
        }
      });

      app.post(routes.signOut, { schema: { summary: "Sign out", description: "Ends the caller's session.", tags: ["identity"] } }, async (request, reply) => {
        if (foreign(request.raw)) return reply.code(403).send({ message: "Only the workspace's own page can sign someone out." });
        const token = readCookie(request.headers.cookie, sessionCookie);
        if (token) await repository.removeSession(hash(token));
        return reply.header("Set-Cookie", cookie(sessionCookie, "", { seconds: 0, secure })).code(204).send();
      });

      return {
        notes: () => [`People sign in with ${providers.map((entry) => entry.name).join(", ")}. The provider must allow the redirect address ${page.origin}${routes.signInReturn(providers[0].id)}`],
      };
    },
  };
  return { identity, serve: signIn.serve };
}
