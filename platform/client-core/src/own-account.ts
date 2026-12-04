import type { AccountError, PasskeyAssertion, PasskeyAttestation, PasskeyCreation, PasskeyRequest } from "@open-workspace/core/accounts";

/*
 * The page's side of accounts of the workspace's own (K7): the calls the sign-in steps make, and the browser's
 * passkey ceremonies turned to and from the JSON the server reads. The server checks everything; the page only
 * carries what the person and their authenticator answered.
 */

const at = (path: string) => window.location.origin + path;

/** A refusal of a step, with the server's reason, which the page turns into its own words. */
export class AccountFailure extends Error {
  readonly status: number;
  readonly reason?: AccountError["reason"];
  readonly provider?: string;
  readonly retryAfter?: number;
  constructor(status: number, body: Partial<AccountError>, retryAfter?: number) {
    super(body.message ?? "workspace.signInError.failed");
    this.status = status;
    this.reason = body.reason;
    this.provider = body.provider;
    this.retryAfter = retryAfter;
  }
}

/** Sends one step; answers its body, or throws an `AccountFailure`. */
export async function accountStep<T>(route: string, body: object = {}, method: "POST" | "PUT" = "POST"): Promise<T> {
  const response = await fetch(at(route), { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  const answer = await response.json().catch(() => ({})) as T & Partial<AccountError>;
  if (!response.ok) throw new AccountFailure(response.status, answer, Number(response.headers.get("Retry-After")) || undefined);
  return answer;
}

/** The message id of a refusal, in the page's own words; the server's English when the page has none. */
export function failureText(error: unknown): string {
  if (!(error instanceof AccountFailure)) return error instanceof DOMException ? "workspace.account.passkeyCancelled" : error instanceof Error ? error.message : String(error);
  const known: Record<string, string> = {
    wrong: "workspace.account.wrong", "slow-down": "workspace.account.slowDown", used: "workspace.account.used",
    exists: "workspace.account.exists", short: "workspace.account.passwordShort", long: "workspace.account.passwordLong", common: "workspace.account.passwordCommon",
    personal: "workspace.account.passwordPersonal", reused: "workspace.account.passwordReused", "sign-in-again": "workspace.owed.signInAgainReason",
  };
  return (error.reason && known[error.reason]) ?? error.message;
}

/** Whether this browser can use passkeys at all. */
export const passkeysHere = () => typeof window !== "undefined" && typeof window.PublicKeyCredential === "function" && Boolean(navigator.credentials);

const bytes = (value: string) => {
  const text = atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "="));
  return Uint8Array.from(text, (character) => character.charCodeAt(0));
};
const text = (value: ArrayBuffer | null | undefined) => {
  if (!value) return null;
  let binary = "";
  for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** Makes a passkey for these options and answers it as the server reads it. */
export async function createPasskey(options: PasskeyCreation): Promise<PasskeyAttestation> {
  const credential = await navigator.credentials.create({
    publicKey: {
      ...options, challenge: bytes(options.challenge), user: { ...options.user, id: bytes(options.user.id) },
      excludeCredentials: options.excludeCredentials.map((entry) => ({ ...entry, id: bytes(entry.id) })),
    },
  }) as PublicKeyCredential | null;
  if (!credential) throw new DOMException("No passkey was made.", "NotAllowedError");
  const response = credential.response as AuthenticatorAttestationResponse;
  return {
    id: credential.id, type: "public-key",
    response: { clientDataJSON: text(response.clientDataJSON)!, attestationObject: text(response.attestationObject)!, transports: response.getTransports?.() ?? [] },
  };
}

/** Signs in with a passkey the browser offers for these options. */
export async function getPasskey(options: PasskeyRequest): Promise<PasskeyAssertion> {
  const credential = await navigator.credentials.get({
    publicKey: { ...options, challenge: bytes(options.challenge), allowCredentials: options.allowCredentials.map((entry) => ({ ...entry, id: bytes(entry.id) })) },
  }) as PublicKeyCredential | null;
  if (!credential) throw new DOMException("No passkey was chosen.", "NotAllowedError");
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id, type: "public-key",
    response: { clientDataJSON: text(response.clientDataJSON)!, authenticatorData: text(response.authenticatorData)!, signature: text(response.signature)!, userHandle: text(response.userHandle) },
  };
}

/** Where the ticket a recovery link gave waits, for the page that lets the person choose a new password. */
export const RESET_TICKET = "ow-password-reset";
