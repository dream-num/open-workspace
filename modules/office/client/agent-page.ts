import { AGENT_PAGE_TOKEN } from "@open-workspace/core/office-review";

/*
 * The page a browser agent works in (AP5, AGP-053): `#/file/<id>/agent?token=<the app's access token>`. An agent that
 * drives a person's browser cannot be told from the person, since its changes carry the person's session; on this page
 * the editor asks its session's ticket and makes its every request to the collaboration service with the app's token
 * instead (collaboration.ts), so what it changes is held as the app's, in its own worktree.
 *
 * The token is taken out of the address the moment the page loads, before anything draws, and whenever the address
 * changes to such a page without a load, before the shell reads it, so that it is in no later history entry, copied
 * link or address to come back to after signing in. It is kept in memory until the editor takes it, and then only by
 * that editor: a reload asks for it again. The address as it was opened stays in the browser's own history. This file
 * is part of the first script and stays this small.
 */

const route = /^#\/file\/([^/?]+)\/agent(?:\?(.*))?$/;
let held: { file: string; token: string } | undefined;
/** The app each agent's page works as, by document, once the editor knows it: "" for an app it could not name. */
const apps = new Map<string, string>();

/** Reads the token from the address, and leaves the address without it. */
export function takeAgentToken(location: Pick<Location, "hash" | "pathname" | "search">, history: Pick<History, "replaceState">) {
  const match = route.exec(location.hash);
  if (!match?.[2]) return;
  const token = new URLSearchParams(match[2]).get(AGENT_PAGE_TOKEN);
  if (token) held = { file: decodeURIComponent(match[1]), token };
  history.replaceState(null, "", `${location.pathname}${location.search}#/file/${match[1]}/agent`);
}

/**
 * Takes the token out of the address now and on every change of it. Called when the first script runs, so that its
 * listener comes before the shell's, which reads the address on the same event.
 */
export function watchAgentToken(target: Pick<Window, "location" | "history" | "addEventListener">) {
  takeAgentToken(target.location, target.history);
  target.addEventListener("hashchange", () => takeAgentToken(target.location, target.history));
}

/** Whether the address is the agent's page of `file`. */
export const onAgentPage = (file: string, hash: string) => decodeURIComponent(route.exec(hash)?.[1] ?? "") === file;

/** The token the agent's page of `file` was opened with, if it was: given once, to the editor that uses it. */
export function takeHeldToken(file: string) {
  if (held?.file !== file) return undefined;
  const { token } = held;
  held = undefined;
  return token;
}

/** Says which app the agent's page of `file` works as, once the editor has asked the workspace. */
export const setAgentApp = (file: string, app: string) => { apps.set(file, app); };
/** The app the agent's page of `file` works as: `undefined` where it is not such a page's document. */
export const agentApp = (file: string) => apps.get(file);
