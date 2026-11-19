import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "./",
  plugins: [react()],
  // Editor workers import shared chunks, which the default IIFE worker format cannot express in a build.
  worker: { format: "es" },
});
