import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { defineConfig, type Plugin, type ViteDevServer, type PreviewServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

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

/**
 * Emits the build's hashed per-pack CSS manifest into `<!--ow-pack-manifest-->` so the synchronous inline `<head>`
 * bootstrap can start fetching the active pack's stylesheet in parallel before main JS parses (U8, zero waterfall).
 */
function interfacePackManifestPlugin(): Plugin {
  return {
    name: "workspace-interface-pack-manifest",
    enforce: "post",
    generateBundle(_options, bundle) {
      const packs: Record<string, { css: string[]; themeColor?: { light: string; dark: string } }> = {};
      const order: { id: string; order: number }[] = [];
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk" || !output.facadeModuleId) continue;
        const match = /[/\\]interfaces[/\\]([a-z0-9-]+)[/\\]bundle\.ts$/.exec(output.facadeModuleId);
        if (!match) continue;
        const dir = match[1];
        const pkgPath = join(process.cwd(), "interfaces", dir, "package.json");
        const meta = existsSync(pkgPath) ? JSON.parse(readFileSync(pkgPath, "utf8")).openWorkspace?.interface : undefined;
        const id = meta?.id ?? dir;
        const css = [...(output.viteMetadata?.importedCss ?? [])];
        packs[id] = { css, ...(meta?.themeColor ? { themeColor: meta.themeColor } : {}) };
        order.push({ id, order: meta?.order ?? 100 });
      }
      order.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      const defaultPack = order[0]?.id;
      if (!defaultPack) return;
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "asset" || !fileName.endsWith(".html") || typeof output.source !== "string") continue;
        const depth = fileName.split("/").length - 1;
        const prefix = depth === 0 ? "./" : "../".repeat(depth);
        const localized = Object.fromEntries(
          Object.entries(packs).map(([id, entry]) => [
            id,
            { ...entry, css: entry.css.map((href) => `${prefix}${posix.normalize(href)}`) },
          ]),
        );
        const script = `<script>window.__OW_PACKS__=${JSON.stringify({ defaultPack, packs: localized })};</script>`;
        output.source = output.source.replace("<!--ow-pack-manifest-->", script);
      }
    },
  };
}

export default defineConfig({
  base: "./",
  build: { rollupOptions: { input: ["index.html", "embed/picker/index.html", "embed/editor/index.html"] } },
  plugins: [
    react(),
    tailwindcss(),
    { name: "workspace-embedded-pages", configureServer: serveEmbeddedEntries, configurePreviewServer: serveEmbeddedEntries },
    interfacePackManifestPlugin(),
  ],
  server: { proxy },
  preview: { proxy },
  // Editor workers import shared chunks, which the default IIFE worker format cannot express in a build.
  worker: { format: "es" },
});
