/*
 * Where a person came from when they open a file from somewhere else in the workspace, such as a card in a Chat thread
 * (CHAT-043): carried in the file's address, so that a reload keeps it and the browser's Back works as well. It names a
 * page of the workspace and what to call the way back. It grants nothing: the page it leads to checks access again.
 */

/** Stable workspace locations used by an app and by a person entering it from another organization. */
export function conversationRoute(id: string, thread?: string, message?: string) {
  const path = ["/chat/c", encodeURIComponent(id)];
  if (thread) path.push("t", encodeURIComponent(thread));
  if (message) path.push("m", encodeURIComponent(message));
  return path.join("/");
}
export const documentRoute = (id: string) => `/file/${encodeURIComponent(id)}`;

/** The catalog uses the original opaque id. An old link may contain a literal percent sign. */
export function fileIdInRoute(segment: string) {
  try { return decodeURIComponent(segment); }
  catch { return segment; }
}

/** What the way back is called: "Back to thread", "Back to conversation", or "Back". */
export const returnLabels = ["thread", "conversation", "page", "site"] as const;
export type ReturnLabel = (typeof returnLabels)[number];

export interface ReturnTarget {
  /** The page's address after `#`, such as `/chat/c/<conversation>/t/<thread>/m/<message>`. */
  route: string;
  label: ReturnLabel;
}

/** Only an address of the workspace's own page: a path, never another site or a script. */
export const isInternalRoute = (route: string) => /^\/(?!\/)[^\s:\\]*$/.test(route) && route.length <= 1024;

/** A page's address with the way back added. */
export function withReturn(route: string, target: ReturnTarget) {
  if (!isInternalRoute(target.route)) return route;
  const separator = route.includes("?") ? "&" : "?";
  return `${route}${separator}from=${encodeURIComponent(target.route)}&back=${target.label}`;
}

/** An address without its way back, and the way back when it names one the workspace may follow. */
export function readReturn(route: string): { path: string; target?: ReturnTarget } {
  const at = route.indexOf("?");
  if (at < 0) return { path: route };
  const query = new URLSearchParams(route.slice(at + 1));
  const from = query.get("from") ?? "";
  const label = (returnLabels as readonly string[]).includes(query.get("back") ?? "") ? query.get("back") as ReturnLabel : "page";
  return { path: route.slice(0, at), ...(from && isInternalRoute(from) ? { target: { route: from, label } } : {}) };
}
