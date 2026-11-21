import { defineConfig } from "vite";

// Builds the render page the workspace server uses for file covers (see modules/office/server/covers).
export default defineConfig({
  root: "render-page",
  base: "./",
  build: { outDir: "../dist-render", emptyOutDir: true, target: "esnext", chunkSizeWarningLimit: 20000 },
  // Some SDK modules read process.env, which a browser page does not have.
  define: { "process.env": "{}" },
  worker: { format: "es" },
});
