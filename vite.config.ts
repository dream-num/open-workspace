import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The workspace server (pnpm server) converts Office and PDF files. Development and preview reach it under the
// page's own origin, so the exchange clients need no cross-origin setup.
const server = process.env.WORKSPACE_SERVER ?? "http://127.0.0.1:3010";
const proxy = { "/universer-api": { target: server, ws: true }, "/workspace-api": server };

export default defineConfig({
  base: "./",
  plugins: [react()],
  server: { proxy },
  preview: { proxy },
  // Editor workers import shared chunks, which the default IIFE worker format cannot express in a build.
  worker: { format: "es" },
});
