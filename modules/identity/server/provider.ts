import type { JsonWebKey } from "node:crypto";
import type { SignInKind } from "@open-workspace/core/api";
import type { ExternalIdentity } from "./repository.ts";

/**
 * One way of signing in that sends the browser somewhere else and waits for it to come back: OpenID Connect
 * today, an OAuth 2.0 provider or SAML the same way later. The module around it keeps the attempt, admits the
 * person and starts the session, so a provider only speaks its protocol.
 */
export interface SignInProvider {
  /** Appears in the routes: /workspace-api/sign-in/<id>. */
  id: string;
  kind: SignInKind;
  /** What the sign-in page calls it. */
  name: string;
  /**
   * Starts an attempt. `url` is where the browser goes, `state` what the provider will hand back, and `memo`
   * whatever `complete` needs to check the answer. `redirect` is the address the provider sends the browser to.
   */
  begin(redirect: string): Promise<{ url: string; state: string; memo: string }>;
  /** Checks the provider's answer, the address the browser came back to, and says who signed in. */
  complete(answer: URL, state: string, memo: string): Promise<ExternalIdentity>;
  /**
   * For a provider that signs people out of the workspace by its own back channel (OpenID Connect Back-Channel Logout
   * 1.0, ENT-011): who it is, the client id it knows the workspace by, and the keys it signs with, read again when
   * `fresh`.
   */
  logout?: { audience: string; issuer(): Promise<string>; keys(fresh: boolean): Promise<JsonWebKey[]> };
}
