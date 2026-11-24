import * as client from "openid-client";
import type { SignInProvider } from "./provider.ts";

/*
 * Signing in with OpenID Connect, as the party that relies on someone else's sign-in. One implementation
 * serves every provider that speaks it: Google, Microsoft Entra, Okta, Keycloak, Authentik and most company
 * directories. The protocol itself, including the checks on the ID token, is openid-client's, which is
 * certified for it.
 *
 * It is the authorization code flow with PKCE: the browser goes to the provider with a challenge, comes back
 * with a code, and the server exchanges the code together with the secret the challenge was made from. The
 * `state` ties the answer to the attempt and the `nonce` ties the ID token to it.
 */
export interface OidcSettings { issuer: string; clientId: string; clientSecret?: string; name?: string }

const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
const text = (value: unknown) => typeof value === "string" && value.trim() ? value.trim() : undefined;

export function oidcProvider({ issuer, clientId, clientSecret, name }: OidcSettings): SignInProvider {
  const server = new URL(issuer);
  // A provider on plain HTTP is taken only on this machine, where a test or a local Keycloak runs.
  const plain = server.protocol === "http:";
  if (plain && !loopback.has(server.hostname)) throw new Error(`WORKSPACE_OIDC_ISSUER=${issuer} must use https. Plain http is accepted only for a provider on this machine.`);

  // The provider is asked what it supports at the first sign-in, not at start, so the server starts while
  // the provider is away. An answer is kept; a failure is asked again next time.
  let found: Promise<client.Configuration> | undefined;
  const configuration = () => found ??= (async () => {
    const execute = plain ? [client.allowInsecureRequests] : [];
    const discovered = await client.discovery(server, clientId, undefined, client.None(), { execute });
    // The standard's default is the secret in the Authorization header; a provider that lists other ways
    // and not that one gets it in the body.
    const ways = discovered.serverMetadata().token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
    const proof = !clientSecret ? client.None()
      : ways.includes("client_secret_basic") ? client.ClientSecretBasic(clientSecret) : client.ClientSecretPost(clientSecret);
    const configured = new client.Configuration(discovered.serverMetadata(), clientId, undefined, proof);
    for (const apply of execute) apply(configured);
    return configured;
  })().catch((error: unknown) => { found = undefined; throw error; });

  // The keys the provider signs logout tokens with, read from its JWKS address and kept ten minutes, as its own
  // published caching usually allows. A token signed by a key not among them makes them be read again.
  let published: { keys: import("node:crypto").JsonWebKey[]; at: number } | undefined;
  async function keys(fresh: boolean) {
    if (!fresh && published && Date.now() - published.at < 10 * 60 * 1000) return published.keys;
    const address = (await configuration()).serverMetadata().jwks_uri;
    if (!address) throw new Error("The provider publishes no keys.");
    const answer = await fetch(address, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
    if (!answer.ok) throw new Error(`The provider's keys could not be read: ${answer.status}.`);
    const body = await answer.json() as { keys?: unknown };
    published = { keys: Array.isArray(body.keys) ? body.keys : [], at: Date.now() };
    return published.keys;
  }

  return {
    id: "oidc",
    kind: "oidc",
    logout: { audience: clientId, issuer: async () => (await configuration()).serverMetadata().issuer, keys },
    name: name ?? "Single sign-on",
    async begin(redirect) {
      const verifier = client.randomPKCECodeVerifier();
      const state = client.randomState();
      const nonce = client.randomNonce();
      const url = client.buildAuthorizationUrl(await configuration(), {
        redirect_uri: redirect, scope: "openid profile email", state, nonce,
        code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: "S256",
      });
      return { url: url.href, state, memo: JSON.stringify({ verifier, nonce }) };
    },
    async complete(answer, state, memo) {
      const { verifier, nonce } = JSON.parse(memo) as { verifier: string; nonce: string };
      const configured = await configuration();
      const tokens = await client.authorizationCodeGrant(configured, answer,
        { pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce, idTokenExpected: true });
      const claims = tokens.claims();
      if (!claims) throw new Error("The provider answered without an ID token.");
      // Most providers put the profile in the ID token. One that keeps to the letter of the standard gives
      // it only at its UserInfo endpoint.
      let profile: Record<string, unknown> = claims;
      if (!text(claims.name) && !text(claims.email) && configured.serverMetadata().userinfo_endpoint) {
        profile = { ...claims, ...await client.fetchUserInfo(configured, tokens.access_token, claims.sub) };
      }
      const email = text(profile.email);
      return {
        issuer: claims.iss, subject: claims.sub, email, emailVerified: profile.email_verified === true, picture: text(profile.picture),
        name: text(profile.name) ?? text(profile.preferred_username) ?? email ?? "Member",
      };
    },
  };
}
