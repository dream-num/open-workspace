import { useEffect, useState } from "react";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { defaultEnabledSuites, type FeatureSuiteId } from "@open-workspace/core/feature-suites";
import { conversationRoute, documentRoute } from "@open-workspace/core/navigation";
import { enterInvitation, type InvitationAnswer, type InvitationDestination, type PendingInvitation } from "@open-workspace/core/organization";
import { routes, SIGN_IN_ERROR, type Session, type SignInError, type SignInMethod } from "@open-workspace/core/api";

/*
 * Who is using this browser, as the workspace server says (platform/server-core/src/identity.ts). A workspace of one's
 * own has one person and nothing to sign in to. A workspace with accounts answers with nobody until someone
 * signs in, and names the ways of doing so; the page then shows its sign-in page instead of an app.
 */

const at = (path: string) => window.location.origin + path;
const understood = (answer: unknown) => Array.isArray((answer as Session | null)?.methods) ? answer as Session : undefined;

/** A temporary transport error leaves the last confirmed identity in place. An explicit denial replaces it. */
export function createSessionReader(fetchSession: () => Promise<Response>, onChanged?: () => void) {
  let confirmed: Session | undefined;
  let confirmedKey: string | undefined;
  let pending: Promise<Session | undefined> | undefined;

  async function ask(): Promise<Session> {
    const response = await fetchSession();
    if (response.status === 401 || response.status === 403) {
      return { principal: null, methods: confirmed?.methods ?? [] };
    }
    if (!response.ok) throw new Error("The session could not be read.");
    const answer = understood(await response.json());
    if (!answer) throw new Error("The response has no workspace session.");
    return answer;
  }

  function read(): Promise<Session | undefined> {
    if (pending) return pending;
    const request: Promise<Session | undefined> = ask().then((answer) => {
      if (pending !== request) return pending ?? confirmed;
      const nextKey = JSON.stringify(answer);
      if (confirmed !== undefined && confirmedKey === nextKey) return confirmed;
      confirmed = answer;
      confirmedKey = nextKey;
      onChanged?.();
      return confirmed;
    }, () => {
      if (pending !== request) return pending ?? confirmed;
      pending = undefined;
      return confirmed;
    });
    pending = request;
    return request;
  }
  return {
    read,
    current: () => confirmed,
    refresh() {
      pending = undefined;
      const request = read();
      // Consumers of the cached session keep the last identity. A caller checking before a scoped read
      // also needs to tell a fresh answer apart from that fallback.
      return request.then((answer) => pending === request ? answer : undefined);
    },
    revalidate() {
      if (!confirmed) return Promise.resolve(false);
      const before = confirmed;
      return this.refresh().then((after) => Boolean(after && after !== before));
    },
  };
}

const listeners = new Set<() => void>();
const sessions = createSessionReader(
  () => fetch(at(routes.session), { cache: "no-store" }),
  () => { listeners.forEach((listener) => listener()); },
);

/** Asks the server once who this browser is. `undefined` when there is no server to ask. */
export const session = sessions.read;

/** Synchronous read of the latest confirmed session, if already loaded. */
export const currentSession = sessions.current;

/** Identifies both the active organization and the person whose view of it this page holds. */
export function sessionScope(who: Session | null | undefined) {
  const principal = who?.principal;
  return principal?.workspace ? JSON.stringify([principal.workspace.id, principal.user.id]) : undefined;
}

/** Said by whoever finds that the server no longer knows this browser, as when the session ran out. */
export function sessionEnded() {
  const fresh = sessions.refresh();
  listeners.forEach((listener) => listener());
  return fresh;
}

/** Refreshes the cached session (e.g. after model connections change) and notifies all `useSession()` subscribers. */
export const refreshSession = sessionEnded;

let revalidating: Promise<void> | undefined;
function revalidateSession() {
  if (listeners.size === 0 || revalidating) return;
  revalidating = sessions.revalidate().then((changed) => {
    if (changed) listeners.forEach((listener) => listener());
  }).finally(() => { revalidating = undefined; });
}

if (typeof window !== "undefined") {
  window.addEventListener("hashchange", revalidateSession);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") revalidateSession();
    });
  }
}

/** The session, kept current: `undefined` while asking, `null` without a server. */
export function useSession(enabled = true) {
  const [who, setWho] = useState<Session | null>();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const ask = () => void session().then((answer) => { if (live) setWho(answer ?? null); });
    ask();
    listeners.add(ask);
    return () => { live = false; listeners.delete(ask); };
  }, [enabled]);
  return enabled ? who : undefined;
}

/** Use the confirmed policy on first paint to avoid fetching portraits in initials-only workspaces. */
export function useDefaultAvatarStyle() {
  const who = useSession();
  return (who === undefined ? sessions.current() : who)?.defaultAvatarStyle;
}

/** Whether the active organization has at least one configured AI model (false while loading or absent). */
export function useModelsConfigured(): boolean {
  return Boolean(useSession()?.modelsConfigured);
}

/** Whether `suiteId` is effectively enabled and visible for `session` (falls back to canonical defaults before session loads). */
export function isSuiteEnabled(who: Session | null | undefined, suiteId: FeatureSuiteId): boolean {
  if (who?.enabledSuites) return who.enabledSuites.includes(suiteId);
  return defaultEnabledSuites(Boolean(who?.modelsConfigured)).includes(suiteId);
}

/** Reactive check for whether a workspace Feature Suite is currently enabled and visible (BP93). */
export function useFeatureSuite(suiteId: FeatureSuiteId): boolean {
  return isSuiteEnabled(useSession(), suiteId);
}

/** Synchronous snapshot of whether `suiteId` is enabled in the latest cached session (for non-React menu builders). */
export function isCurrentSuiteEnabled(suiteId: FeatureSuiteId): boolean {
  return isSuiteEnabled(sessions.current(), suiteId);
}

/** Subscribes to cached session refreshes (e.g. after toggling a Feature Suite in Admin). */
export function subscribeSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The token of a link the page was opened at (K7): `#/join/<token>` for an account or an invitation, `#/recover/<token>` to get back in. */
export function linkRoute(route: string): { kind: "join" | "recover"; token: string } | undefined {
  const match = /^\/(join|recover)\/([\w-]{20,100})$/.exec(route);
  return match ? { kind: match[1] as "join" | "recover", token: match[2] } : undefined;
}

/** Where a way of signing in starts. The server brings the browser back to the address it is on now. */
export const signInAddress = (method: SignInMethod) => `${at(method.start ?? "")}?return=${encodeURIComponent(window.location.hash)}`;

/** Works in another of one's organizations: the page starts over in it, as its files and settings are its own. */
export async function switchWorkspace(workspace: string, destination: boolean | `#/${string}` = false) {
  const response = await fetch(at(routes.sessionWorkspace), {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ workspace }),
  });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message ?? response.statusText);
  // Change a scoped address only after the server has accepted the new membership.
  if (typeof destination === "string") window.history.replaceState(null, "", destination);
  else if (!destination) window.location.assign(window.location.pathname + "#/");
  window.location.reload();
}

// Only this tab's intention crosses its reload. The server owns the people, destination and invitation identity.
const pendingPartner = "ow.awaitingPartner";
export function expectPartnerArrival() {
  try { sessionStorage.setItem(pendingPartner, crypto.randomUUID()); } catch { /* Storage may be unavailable in a private browsing context. */ }
}

/** A real authorized screen has opened; leaving the welcome before the destination loads records no arrival. */
export async function openedPartnerPlace(destination: InvitationDestination) {
  try {
    const visit = sessionStorage.getItem(pendingPartner);
    if (!visit) return;
    const expected = destination.type === FILE_RESOURCE_TYPE ? documentRoute(destination.id) : conversationRoute(destination.id);
    const { callCapability } = await import("./capabilities");
    if (window.location.hash.split("?")[0] !== "#" + expected) return;
    await callCapability(enterInvitation.id, { destination });
    if (sessionStorage.getItem(pendingPartner) === visit) sessionStorage.removeItem(pendingPartner);
  } catch { /* A later successful open can retry. A failed report must not block the document or space. */ }
}

/** Accepts or declines an invitation to the caller's address. Accepting moves the page into the organization joined. */
export function invitationRoute(answer: InvitationAnswer | null, workspace: string) {
  const destination = answer?.workspace?.id === workspace ? answer.destination : undefined;
  if (!destination || typeof destination.id !== "string" || !destination.id) return "/";
  if (destination.type === FILE_RESOURCE_TYPE) return documentRoute(destination.id);
  if (destination.type === "chat.conversation") return conversationRoute(destination.id);
  return "/";
}

export async function answerInvitation({ id, workspace }: Pick<PendingInvitation, "id" | "workspace">, accept: boolean) {
  const response = await fetch(at(routes.invitation(id)), { method: accept ? "POST" : "DELETE" });
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).message ?? response.statusText);
  if (accept) {
    const answer: InvitationAnswer | null = await response.json().catch(() => null);
    const route = invitationRoute(answer, workspace);
    if (route !== "/") expectPartnerArrival();
    // Replacing the address does not send hashchange to the old organization's mounted apps.
    window.history.replaceState(null, "", window.location.pathname + "#" + route);
    window.location.reload();
  } else sessionEnded();
}

export async function signOut() {
  await fetch(at(routes.signOut), { method: "POST" }).catch(() => undefined);
  // Everything the page holds belonged to the person who left, so it starts over.
  window.location.reload();
}

/** The message ids of the reasons. */
const reasons: Record<SignInError, string> = {
  denied: "workspace.signInError.denied",
  "not-allowed": "workspace.signInError.notAllowed",
  failed: "workspace.signInError.failed",
};

/** Reads why the last sign-in attempt did not end in a session, without mutating the address during render. */
export function readSignInError() {
  const address = new URL(window.location.href);
  const reason = address.searchParams.get(SIGN_IN_ERROR);
  if (!reason) return undefined;
  return reasons[reason as SignInError] ?? reasons.failed;
}

/** Removes any sign-in error query parameter from the address after commit. */
export function clearSignInError() {
  const address = new URL(window.location.href);
  if (!address.searchParams.has(SIGN_IN_ERROR)) return;
  address.searchParams.delete(SIGN_IN_ERROR);
  window.history.replaceState(null, "", address);
}

/** Why the last attempt to sign in did not end in a session. It is read from the address and taken out of it. */
export function takeSignInError() {
  const error = readSignInError();
  if (error) clearSignInError();
  return error;
}
