import { AGENT_PAGE_TOKEN } from "@open-workspace/core/office-review";

/*
 * The page a browser agent works in (AP5, AGP-053): `#/file/<id>/agent?token=<the app's access token>`. An agent that
 * drives a person's browser cannot be told from the person, since its changes carry the person's session; on this page
 * the editor asks its session's ticket and makes its every request to the collaboration service with the app's token
 * instead (collaboration.ts), so what it changes is held as the app's, in its own worktree.
 *
 * The token is taken out of the address the moment the page loads, before anything draws, so that it is in no history
 * entry, bookmark or screenshot of the address bar, and it is kept in this page's memory alone: a reload asks for it
 * again. This file is part of the first script and stays this small.
 */

const route = /^#\/file\/([^/?]+)\/agent(?:\?(.*))?$/;
let held: { file: string; token: string } | undefined;

/** Reads the token from the address once, and leaves the address without it. */
export function takeAgentToken(location: Pick<Location, "hash" | "pathname" | "search">, history: Pick<History, "replaceState">) {
  const match = route.exec(location.hash);
  if (!match?.[2]) return;
  const token = new URLSearchParams(match[2]).get(AGENT_PAGE_TOKEN);
  if (token) held = { file: decodeURIComponent(match[1]), token };
  history.replaceState(null, "", `${location.pathname}${location.search}#/file/${match[1]}/agent`);
}

/** Whether the address is the agent's page of `file`. */
export const onAgentPage = (file: string, hash: string) => decodeURIComponent(route.exec(hash)?.[1] ?? "") === file;

/** The token the agent's page of `file` was opened with, if it was. */
export const agentToken = (file: string) => held?.file === file ? held.token : undefined;
