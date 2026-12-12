import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CalendarExternalAccountRecord, CalendarProviderConnectionRecord } from "./coexistence-repository.ts";
import { DEFAULT_ADDRESS_RULES, EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS, guardedProviderFetch, readBoundedResponseJson } from "./providers/types.ts";

export const googleCallback = "/workspace-api/calendar/google/callback";
const google = "https://www.googleapis.com";
const tokenEndpoint = "https://oauth2.googleapis.com/token";
const maxBytes = 64 * 1024;

export interface GoogleGrant {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  renewedAt?: number;
  consentId?: string;
  refreshing?: { id: string; until: number };
  clientId: string;
  primary: string;
  write: boolean;
}
export interface GoogleAuthorization {
  connectionId: string;
  accountId?: string;
  write: boolean;
}
interface TokenAnswer {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  error?: string;
}
export function googleRedirect(origin?: string) {
  if (!origin) return;
  const url = new URL(origin);
  if (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    return url.origin + googleCallback;
  }
}
export function supportsGoogleLogin(connection: CalendarProviderConnectionRecord) {
  return connection.kind === "google" && connection.clientId && connection.secretSealed &&
    (!connection.endpointUrl || connection.endpointUrl === google);
}

function scopes(write: boolean) {
  return ["calendar.calendarlist.readonly", "calendar.freebusy", ...(write ? ["calendar.events"] : [])]
    .map(name => google + "/auth/" + name);
}
function invalid() {
  return new WorkspaceError("invalid_input", "Start Google sign-in again from External calendars.");
}
export function rejectedGoogleGrant() {
  return new WorkspaceError("precondition_failed", "Reconnect Google Calendar.", { detail: { reconnect: true, provider: "google" } });
}

export function googleOAuth(options: { origin?: string; now: () => number; fetch?: typeof fetch;
  connection: (workspace: string, id: string) => Promise<CalendarProviderConnectionRecord | undefined>;
  account: (workspace: string, id: string) => Promise<CalendarExternalAccountRecord | undefined>;
  grant: (ref?: string) => Promise<GoogleGrant | undefined>;
  secret: (ref: string) => Promise<string | undefined>;
}) {
  const redirect = googleRedirect(options.origin);
  const fetcher = options.fetch ?? guardedProviderFetch(DEFAULT_ADDRESS_RULES, maxBytes, EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS);
  async function request<T>(url: string, init: RequestInit) {
    try {
      const response = await fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(EXTERNAL_CALENDAR_FETCH_TIMEOUT_MS) });
      const value = await readBoundedResponseJson<T>(response, maxBytes, "Google");
      if (response.ok) return value;
      if (response.status === 400 && (value as TokenAnswer)?.error === "invalid_grant") throw rejectedGoogleGrant();
    } catch (error) {
      if (error instanceof WorkspaceError && error.code === "precondition_failed") throw error;
    }
    throw new WorkspaceError("unavailable", "Google sign-in is unavailable. Try again later.", { retryable: true });
  }

  async function client(connection: CalendarProviderConnectionRecord) {
    const secret = supportsGoogleLogin(connection) && connection.enabled && await options.secret(connection.secretSealed!);
    if (!secret || !redirect) throw new WorkspaceError("not_configured", "Configure a Google web application with the workspace callback URL.");
    return { client_id: connection.clientId!, client_secret: secret };
  }

  async function tokens(connection: CalendarProviderConnectionRecord, fields: Record<string, string>) {
    const body = new URLSearchParams({ ...await client(connection), ...fields });
    const answer = await request<TokenAnswer>(tokenEndpoint, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } });
    if (!answer?.access_token || !answer.expires_in || !Number.isFinite(answer.expires_in) || answer.expires_in <= 0) throw invalid();
    return { accessToken: answer.access_token, refreshToken: answer.refresh_token, expiresAt: options.now() + answer.expires_in * 1000,
      granted: answer.scope?.split(" ") };
  }

  // Bind the authorization code to the initiating member, provider configuration
  // and account. The verifier stays server-side, even across API replicas.
  async function session(context: ExecutionContext, input: GoogleAuthorization, nonce: string) {
    if (context.actor.kind !== "person" || context.delegation) throw new WorkspaceError("forbidden", "Connect your own Google calendar.");
    const connection = await options.connection(context.workspace, input.connectionId);
    if (!connection || !connection.enabled || (input.write && !connection.orgWriteAllowed)) throw invalid();
    const account = input.accountId ? await options.account(context.workspace, input.accountId) : undefined;
    if (input.accountId && (!account || account.connectionId !== connection.id || account.userId !== context.actor.id || account.status === "disabled")) throw invalid();
    // A hand-entered calendar id (including "primary") does not prove who
    // granted access. Only reconnect an account with a verified Google identity.
    const prior = account && await options.grant(account.credentialSealed);
    if (account && !prior) throw invalid();
    const { client_id, client_secret } = await client(connection);
    const binding = JSON.stringify([context.workspace, context.actor.id, client_id, redirect, connection.updatedAt,
      account?.credentialSealed, account?.externalAccountLabel, account?.userWriteEnabled, prior?.consentId, nonce]);
    const sign = (purpose: string) => createHmac("sha256", client_secret).update(purpose).update(binding).digest("base64url");
    return { connection, account, prior, client_id, signature: sign("state"), verifier: sign("pkce") };
  }

  return {
    async start(context: ExecutionContext, input: GoogleAuthorization) {
      const payload = Buffer.from(JSON.stringify([input.connectionId, input.accountId, input.write, options.now(), randomBytes(24).toString("base64url")])).toString("base64url");
      const { prior, client_id, signature, verifier } = await session(context, input, payload);
      const query = new URLSearchParams({ client_id, redirect_uri: redirect!, response_type: "code", state: payload + "." + signature,
        access_type: "offline", prompt: "consent", scope: scopes(input.write).join(" "),
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
      if (prior) query.set("login_hint", prior.primary);
      return { url: "https://accounts.google.com/o/oauth2/v2/auth?" + query };
    },
    async finish(context: ExecutionContext, state: string, code: string) {
      const [payload, signature, tail] = state.split(".");
      if (!payload || !signature || tail !== undefined || !code) throw invalid();
      let decoded: unknown;
      try { decoded = JSON.parse(Buffer.from(payload, "base64url").toString()); } catch { throw invalid(); }
      if (!Array.isArray(decoded)) throw invalid();
      const [connectionId, accountId, write, started] = decoded;
      if (typeof connectionId !== "string" || (accountId !== null && typeof accountId !== "string") || typeof write !== "boolean" ||
          typeof started !== "number" || started > options.now() || options.now() - started > 600_000) throw invalid();
      const pending = await session(context, { connectionId, accountId, write }, payload);
      if (Buffer.byteLength(signature) !== pending.signature.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(pending.signature))) throw invalid();
      const answer = await tokens(pending.connection, { grant_type: "authorization_code", code, redirect_uri: redirect!, code_verifier: pending.verifier });
      if (!answer.refreshToken || !scopes(write).every(scope => answer.granted?.includes(scope))) throw invalid();
      const primary = await request<{ id: string }>(google + "/calendar/v3/users/me/calendarList/primary?fields=id",
        { headers: { authorization: "Bearer " + answer.accessToken } });
      if (!primary?.id || !primary.id.includes("@")) throw invalid();
      const prior = pending.prior?.primary;
      if (prior && primary.id.toLowerCase() !== prior.toLowerCase()) throw new WorkspaceError("conflict", "Choose the original Google account.");
      const grant: GoogleGrant = { clientId: pending.client_id, primary: primary.id, write, accessToken: answer.accessToken,
        refreshToken: answer.refreshToken, expiresAt: answer.expiresAt };
      return { connection: pending.connection, account: pending.account, grant };
    },
    async refresh(connection: CalendarProviderConnectionRecord, prior: GoogleGrant): Promise<GoogleGrant> {
      if (prior.clientId !== connection.clientId || !supportsGoogleLogin(connection)) throw rejectedGoogleGrant();
      const next = await tokens(connection, { grant_type: "refresh_token", refresh_token: prior.refreshToken });
      if (next.granted && !scopes(prior.write).every(scope => next.granted!.includes(scope))) throw rejectedGoogleGrant();
      return { ...prior, renewedAt: options.now(), accessToken: next.accessToken, expiresAt: next.expiresAt, refreshToken: next.refreshToken || prior.refreshToken };
    },
  };
}
