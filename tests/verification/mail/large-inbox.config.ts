import { defineConfig } from "@playwright/test";
import desktop from "./playwright.config";

export default defineConfig(desktop, { testMatch: "large-inbox.pw.ts", outputDir: "../../../test-results/mail-large-inbox" });
