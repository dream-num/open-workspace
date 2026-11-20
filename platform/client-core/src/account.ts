import { useEffect, useState } from "react";
import { routes, SIGN_IN_ERROR, type Session, type SignInError, type SignInMethod } from "@open-workspace/core/api";

/*
 * Who is using this browser, as the workspace server says (platform/server-core/src/identity.ts). A workspace of one's
 * own has one person and nothing to sign in to. A workspace with accounts answers with nobody until someone
 * signs in, and names the ways of doing so; the page then shows its sign-in page instead of an app.
 */

const at = (path: string) => window.location.origin + path;
const understood = (answer: unknown) => Array.isArray((answer as Session | null)?.methods) ? answer as Session : undefined;

let pending: Promise<Session | undefined> | undefined;
/** Asks the server once who this browser is. `undefined` when there is no server to ask. */
export function session() {
  return pending ??= fetch(at(routes.session), { cache: "no-store" })
    .then(async (response) => response.ok ? understood(await response.json()) : undefined)
    .catch(() => undefined);
}

const listeners = new Set<() => void>();
/** Said by whoever finds that the server no longer knows this browser, as when the session ran out. */
export function sessionEnded() {
  pending = undefined;
  listeners.forEach((listener) => listener());
}

/** The session, kept current: `undefined` while asking, `null` without a server. */
export function useSession() {
  const [who, setWho] = useState<Session | null>();
  useEffect(() => {
    let live = true;
    const ask = () => void session().then((answer) => { if (live) setWho(answer ?? null); });
    ask();
    listeners.add(ask);
    return () => { live = false; listeners.delete(ask); };
  }, []);
  return who;
}

/** Where a way of signing in starts. The server brings the browser back to the address it is on now. */
export const signInAddress = (method: SignInMethod) => `${at(method.start ?? "")}?return=${encodeURIComponent(window.location.hash)}`;

export async function signOut() {
  await fetch(at(routes.signOut), { method: "POST" }).catch(() => undefined);
  // Everything the page holds belonged to the person who left, so it starts over.
  window.location.reload();
}

const reasons: Record<SignInError, string> = {
  denied: "Signing in was cancelled.",
  "not-allowed": "That account may not use this workspace. Ask whoever runs it to let you in.",
  failed: "Signing in did not work. Try again.",
};

/** Why the last attempt to sign in did not end in a session. It is read from the address and taken out of it. */
export function takeSignInError() {
  const address = new URL(window.location.href);
  const reason = address.searchParams.get(SIGN_IN_ERROR);
  if (!reason) return undefined;
  address.searchParams.delete(SIGN_IN_ERROR);
  window.history.replaceState(null, "", address);
  return reasons[reason as SignInError] ?? reasons.failed;
}
