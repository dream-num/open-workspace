import { EMBED_APP_BRIDGE, EMBED_PROTOCOL, embedRoutes, isAppAudience, isEmbedOrigin, type EmbedEntry, type EmbedFrameMessage } from "@open-workspace/core/embedding";

export class EmbedRequestError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Embedded request failed (HTTP ${status}).`);
    this.status = status;
  }
}

/** Where the frame's messages go: the portal's window, or the native app's bridge (K5). */
type Deliver = (message: EmbedFrameMessage) => void;
export type EmbedHost = "portal" | "app";

export type EmbedConnection = ReturnType<typeof connect>;
export function connect(audience: string, token: string, deliver: Deliver = (message) => window.parent.postMessage(message, audience), host: EmbedHost = "portal") {
  let credential = token;
  let closing: (() => void) | undefined;
  return {
    host,
    audience,
    async request<T>(route: typeof embedRoutes.session | typeof embedRoutes.content, change?: unknown, signal?: AbortSignal): Promise<T> {
      const response = await fetch(route, {
        method: change === undefined ? "GET" : "PUT", credentials: "omit", cache: "no-store", redirect: "error", signal,
        headers: { Authorization: `Bearer ${credential}`, "X-Workspace-Embed-Audience": audience, ...(change === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(change === undefined ? {} : { body: JSON.stringify(change) }),
      });
      if (!response.ok) throw new EmbedRequestError(response.status);
      return response.json() as Promise<T>;
    },
    send(message: EmbedFrameMessage) { deliver(message); },
    /** An app renews its session before it runs out; the open editor keeps going on the new credential. */
    renew(next: string) { credential = next; },
    /** The editor says how it closes; without one open there is nothing to save. */
    onClose(handler: (() => void) | undefined) { closing = handler; },
    close() {
      if (closing) closing();
      else deliver({ protocol: EMBED_PROTOCOL, type: "closed", saved: true });
    },
  };
}

/** A portal may replace a session without navigating. Credentials live only in the frame's memory. */
export function listenForPortal(entry: EmbedEntry, accept: (connection: EmbedConnection) => void) {
  const audience = new URLSearchParams(window.location.search).get("parent");
  if (window.parent === window || window.parent !== window.top || !isEmbedOrigin(audience)) return undefined;
  let current: EmbedConnection | undefined;
  const receive = (event: MessageEvent) => {
    if (event.source !== window.parent || event.origin !== audience) return;
    const message = event.data;
    if (message?.protocol !== EMBED_PROTOCOL) return;
    if (message.type === "open" && typeof message.token === "string" && message.token) {
      current = connect(audience, message.token);
      accept(current);
    } else if (message.type === "close") current?.close();
  };
  window.addEventListener("message", receive);
  window.parent.postMessage({ protocol: EMBED_PROTOCOL, type: "ready", entry } satisfies EmbedFrameMessage, audience);
  return () => window.removeEventListener("message", receive);
}

type Bridge = { postMessage(message: unknown): void };
/** The bridge a native app installed in its WebView, if any: iOS takes the message as it is, Android as text. */
function appBridge(): Deliver | undefined {
  const scope = window as unknown as { webkit?: { messageHandlers?: Record<string, Bridge | undefined> } } & Record<string, Bridge | undefined>;
  const ios = scope.webkit?.messageHandlers?.[EMBED_APP_BRIDGE.ios];
  if (typeof ios?.postMessage === "function") return (message) => ios.postMessage(message);
  const android = scope[EMBED_APP_BRIDGE.android];
  if (typeof android?.postMessage === "function") return (message) => android.postMessage(JSON.stringify(message));
  return undefined;
}

/**
 * A native app's WebView (K5): the page is the top window, the app talks to it by evaluating `window.postMessage` in
 * it, and hears it through its bridge. Only the page's own window at its own origin is listened to, so a frame the
 * document holds cannot speak for the app. A second `open` from the same app renews the session in place.
 */
export function listenForApp(entry: EmbedEntry, accept: (connection: EmbedConnection, renewed: boolean) => void) {
  if (new URLSearchParams(window.location.search).get("host") !== "app" || window.parent !== window) return undefined;
  const deliver = appBridge();
  if (!deliver) return undefined;
  let current: EmbedConnection | undefined;
  const receive = (event: MessageEvent) => {
    if (event.source !== window || event.origin !== window.location.origin) return;
    const message = event.data;
    if (message?.protocol !== EMBED_PROTOCOL) return;
    if (message.type === "open" && typeof message.token === "string" && message.token && isAppAudience(message.audience)) {
      const open = current;
      if (open && open.audience === message.audience) {
        open.renew(message.token);
        accept(open, true);
      } else {
        current = connect(message.audience, message.token, deliver, "app");
        accept(current, false);
      }
    } else if (message.type === "close") current?.close();
  };
  window.addEventListener("message", receive);
  deliver({ protocol: EMBED_PROTOCOL, type: "ready", entry });
  return () => window.removeEventListener("message", receive);
}
