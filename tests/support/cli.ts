import { execSync, spawn } from "node:child_process";
import { accessSync, constants, cpSync, existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";
import { PAGE, visit } from "./accounts";

/** Install the checked-out, private package into an isolated profile without fetching or publishing packages. */
export function installCli(home: string) {
  const source = join(home, "source");
  mkdirSync(source);
  cpSync("apps/cli/package.json", join(source, "package.json"));
  cpSync("apps/cli/src", join(source, "src"), { recursive: true });
  symlinkSync(resolve("apps/cli/node_modules"), join(source, "node_modules"), "junction");
  const installation = join(home, "installation");
  mkdirSync(installation);
  execSync("npm install --prefix . --offline --ignore-scripts --no-audit --no-fund --no-package-lock ../source", { cwd: installation, stdio: "pipe" });
  accessSync(join(installation, "node_modules/.bin", process.platform === "win32" ? "open-workspace.cmd" : "open-workspace"), constants.F_OK);
}

export function cli(home: string, ...args: string[]) {
  const installed = join(home, "installation/node_modules", "@open-workspace", "cli", "src", "main.ts");
  const fromPackage = existsSync(installed);
  const env = { ...process.env, XDG_CONFIG_HOME: home, WORKSPACE_SERVER: PAGE };
  // Windows installs a .cmd shim. Invoke its installed Node entry directly without interpreting arguments in a shell.
  const child = fromPackage && process.platform !== "win32"
    ? spawn(join(home, "installation/node_modules/.bin/open-workspace"), args, { env })
    : spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning",
      fromPackage ? installed : "apps/cli/src/main.ts", ...args], { env });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => { out += String(chunk); });
  child.stderr.on("data", (chunk) => { err += String(chunk); });
  const ended = new Promise<number>((resolve) => child.on("close", (code) => resolve(code ?? 1)));
  return { output: () => out, errors: () => err, ended };
}

/**
 * Signs the command line in with a code Grace confirms on the page. `trust` ticks "Trust this terminal" and chooses its
 * duration by the words the page shows ("1 day"); left out, the box stays as it starts, empty.
 */
export async function signInCli(home: string, page: Page, trust?: string) {
  const login = cli(home, "login");
  await expect.poll(() => /enter the code ([A-Z]{4}-[A-Z]{4})/.exec(login.output())?.[1], { timeout: 20_000 }).toBeTruthy();
  const code = /enter the code ([A-Z]{4}-[A-Z]{4})/.exec(login.output())![1];
  expect(login.output()).toContain(`${PAGE}/#/device`);
  await visit(page, "#/device");
  await page.getByLabel("Enter the code shown on your device").fill(code);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Open Workspace CLI wants to access your Open Workspace account" })).toBeVisible();
  const trusting = page.getByRole("checkbox", { name: "Trust this terminal", exact: true });
  await expect(trusting).not.toBeChecked();
  if (trust) {
    await trusting.check();
    await page.locator(".consent-trust select").selectOption({ label: trust });
  }
  await page.getByRole("button", { name: /^Allow everything these permissions cover / }).click();
  await expect(page.getByRole("heading", { name: "You're signed in" })).toBeVisible();
  expect(await login.ended, login.errors()).toBe(0);
  expect(login.output()).toContain(`Signed in to ${PAGE}`);
}
