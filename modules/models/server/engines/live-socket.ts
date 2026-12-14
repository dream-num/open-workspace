import { ProviderFailure, type Endpoint } from "../providers/index.ts";

/** Relay keys only go to the configured relay. Never put keys in URLs or diagnostics. */
export function liveSocket(endpoint: Endpoint, model: string) {
  const url = new URL(endpoint.address);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || (url.protocol !== "https:" && !(local && url.protocol === "http:"))) {
    throw new ProviderFailure("refused", "Live speech needs HTTPS.");
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.search = "";
  url.hash = "";
  const headers = new Headers();
  if (endpoint.preset === "openrouter") {
    url.pathname = url.pathname.replace(/(?:\/v1)?\/?$/, "") + "/alpha/realtime";
    url.searchParams.set("model", model);
    headers.set("Authorization", "Bearer " + (endpoint.key ?? ""));
  } else if (endpoint.family === "google") {
    url.pathname = url.pathname.replace(/(?:\/v1beta)?\/?$/, "") + "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
    headers.set("x-goog-api-key", endpoint.key ?? "");
  } else {
    throw new ProviderFailure("refused", "Unsupported live speech connection.");
  }
  const socket = new WebSocket(url, { headers });
  socket.binaryType = "arraybuffer";
  return socket;
}
