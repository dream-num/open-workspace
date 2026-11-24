import { defineConfig, type ViteDevServer, type PreviewServer } from "vite";
import react from "@vitejs/plugin-react";

// The workspace server (pnpm serve) converts Office and PDF files. Development and preview reach it under the
// page's own origin, so the exchange clients need no cross-origin setup.
const server = process.env.WORKSPACE_SERVER ?? "http://127.0.0.1:3010";
// The links to files (/d/<id>) and to published Sites (/s/<name>), and the files apps read to claim them, are the server's too. The live channel is a
// WebSocket that keeps the page's host, which the server compares with the page's origin.
const proxy = { "/universer-api": { target: server, ws: true }, "/workspace-api/live": { target: server, ws: true }, "/workspace-api/models/voice": { target: server, ws: true }, "/workspace-api/rtc/signaling": { target: server, ws: true }, "/workspace-api": server, "/d/": server, "/s/": server, "^/company$": server, "/.well-known/": server };

// Static hosting serves each embedded directory index. Vite's SPA fallback would send the default
// workspace home for an extensionless address without its trailing slash.
function serveEmbeddedEntries(server: ViteDevServer | PreviewServer) {
  server.middlewares.use((request, _response, next) => {
    if (request.url && (request.method === "GET" || request.method === "HEAD")) {
      request.url = request.url.replace(/^\/embed\/(picker|editor)(?=\?|$)/, "/embed/$1/index.html");
    }
    next();
  });
}

export default defineConfig({
  base: "./",
  build: { rollupOptions: { input: ["index.html", "embed/picker/index.html", "embed/editor/index.html"] } },
  plugins: [react(), { name: "workspace-embedded-pages", configureServer: serveEmbeddedEntries, configurePreviewServer: serveEmbeddedEntries }],
  server: { proxy },
  preview: { proxy },
  // Editor workers import shared chunks, which the default IIFE worker format cannot express in a build.
  worker: { format: "es" },
});
