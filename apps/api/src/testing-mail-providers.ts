import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

export const providerFixtureSecret = "org-app-secret";
export async function launchMailProviders(context: TestContext) {
  const file = fileURLToPath(new URL("../../../tests/support/mail-providers.mjs", import.meta.url));
  const child = spawn(process.execPath, [file], { env: { ...process.env, PORT: "0", CLIENT_ID: "org-app", CLIENT_SECRET: providerFixtureSecret }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return JSON.parse(line.slice(line.indexOf("{"))) as { http: string; imap: number; smtp: number };
}
