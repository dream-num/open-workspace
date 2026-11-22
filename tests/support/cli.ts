import { spawn } from "node:child_process";
import { expect, type Page } from "@playwright/test";
import { PAGE, visit } from "./accounts";

export function cli(home: string, ...args: string[]) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", "apps/cli/src/main.ts", ...args], {
    env: { ...process.env, XDG_CONFIG_HOME: home, WORKSPACE_SERVER: PAGE },
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => { out += String(chunk); });
  child.stderr.on("data", (chunk) => { err += String(chunk); });
  const ended = new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? 1)));
  return { output: () => out, errors: () => err, ended };
}

export async function signInCli(home: string, page: Page) {
  const login = cli(home, "login");
  await expect.poll(() => /enter the code ([A-Z]{4}-[A-Z]{4})/.exec(login.output())?.[1], { timeout: 20_000 }).toBeTruthy();
  const code = /enter the code ([A-Z]{4}-[A-Z]{4})/.exec(login.output())![1];
  expect(login.output()).toContain(`${PAGE}/#/device`);
  await visit(page, "#/device");
  await page.getByLabel("Enter the code shown on your device").fill(code);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Open Workspace CLI wants to access your Open Workspace account" })).toBeVisible();
  await page.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(page.getByRole("heading", { name: "You're signed in" })).toBeVisible();
  expect(await login.ended, login.errors()).toBe(0);
  expect(login.output()).toContain(`Signed in to ${PAGE}`);
}
