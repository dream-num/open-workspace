import { ProviderFailure, type Endpoint } from "../providers/index.ts";

/** The transcription SDK uses a separate socket constructor, independent of its fetch hook. */
export function transcriptionSocket(transport: NonNullable<Endpoint["transport"]>) {
  return class {
    readonly socket: WebSocket;
    onopen: ((event: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    onclose: ((event: unknown) => void) | null = null;

    constructor(url: string | URL, protocols?: string | string[], options?: { headers?: Record<string, string | undefined> }) {
      const headers = new Headers();
      for (const [key, value] of Object.entries(options?.headers ?? {})) {
        if (value !== undefined) headers.set(key, value);
      }
      const init = { headers, protocols: typeof protocols === "string" ? [protocols] : protocols };
      Object.assign(init, { dispatcher: transport.dispatcher });
      this.socket = new WebSocket(url, init);
      this.socket.onopen = event => this.onopen?.(event);
      this.socket.onmessage = event => this.onmessage?.(event);
      this.socket.onerror = event => this.onerror?.(event);
      this.socket.onclose = event => this.onclose?.(event);
    }

    get readyState() { return this.socket.readyState; }
    get bufferedAmount() { return this.socket.bufferedAmount; }
    send(data: string | Uint8Array | ArrayBuffer) { this.socket.send(data); }
    close(code?: number, reason?: string) { this.socket.close(code, reason); }
  };
}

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
  if (endpoint.preset === "qwen") {
    url.pathname = url.pathname.replace(/(?:\/compatible-mode)?(?:\/v1)?\/?$/, "") + "/api-ws/v1/realtime";
    url.searchParams.set("model", model);
    headers.set("Authorization", "Bearer " + (endpoint.key ?? ""));
  } else if (endpoint.preset === "openrouter") {
    url.pathname = url.pathname.replace(/(?:\/v1)?\/?$/, "") + "/alpha/realtime";
    url.searchParams.set("model", model);
    headers.set("Authorization", "Bearer " + (endpoint.key ?? ""));
  } else if (endpoint.family === "google") {
    url.pathname = url.pathname.replace(/(?:\/v1beta)?\/?$/, "") + "/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
    headers.set("x-goog-api-key", endpoint.key ?? "");
  } else {
    throw new ProviderFailure("refused", "Unsupported live speech connection.");
  }
  const init = { headers };
  if (endpoint.transport) Object.assign(init, { dispatcher: endpoint.transport.dispatcher });
  const socket = new WebSocket(url, init);
  socket.binaryType = "arraybuffer";
  return socket;
}
