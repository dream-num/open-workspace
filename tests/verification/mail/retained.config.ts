import { defineConfig } from "@playwright/test";
import desktop from "./playwright.config";

export default defineConfig(desktop, { testMatch: "retained.pw.ts", outputDir: "../../../test-results/mail-retained" });
