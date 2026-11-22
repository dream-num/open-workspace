import { EMBED_PROTOCOL, embedRoutes, isEmbedOrigin, type EmbedEntry, type EmbedFrameMessage } from "@open-workspace/core/embedding";

export class EmbedRequestError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`Embedded request failed (HTTP ${status}).`);
    this.status = status;
  }
}

export type EmbedConnection = ReturnType<typeof connect>;
export function connect(audience: string, token: string) {
  const parent = window.parent;
  return {
    async request<T>(route: typeof embedRoutes.session | typeof embedRoutes.content, change?: unknown, signal?: AbortSignal): Promise<T> {
      const response = await fetch(route, {
        method: change === undefined ? "GET" : "PUT", credentials: "omit", cache: "no-store", redirect: "error", signal,
        headers: { Authorization: `Bearer ${token}`, "X-Workspace-Embed-Audience": audience, ...(change === undefined ? {} : { "Content-Type": "application/json" }) },
        ...(change === undefined ? {} : { body: JSON.stringify(change) }),
      });
      if (!response.ok) throw new EmbedRequestError(response.status);
      return response.json() as Promise<T>;
    },
    send(message: EmbedFrameMessage) { parent.postMessage(message, audience); },
  };
}

/** A portal may replace a session without navigating. Credentials live only in the frame's memory. */
export function listenForPortal(entry: EmbedEntry, accept: (connection: EmbedConnection) => void) {
  const audience = new URLSearchParams(window.location.search).get("parent");
  if (window.parent === window || window.parent !== window.top || !isEmbedOrigin(audience)) return undefined;
  const receive = (event: MessageEvent) => {
    if (event.source !== window.parent || event.origin !== audience) return;
    const message = event.data;
    if (message?.protocol === EMBED_PROTOCOL && message.type === "open" && typeof message.token === "string" && message.token) {
      accept(connect(audience, message.token));
    }
  };
  window.addEventListener("message", receive);
  window.parent.postMessage({ protocol: EMBED_PROTOCOL, type: "ready", entry } satisfies EmbedFrameMessage, audience);
  return () => window.removeEventListener("message", receive);
}
