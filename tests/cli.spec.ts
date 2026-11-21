import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { openTheOrganization, PAGE, signInAs, visit, workIn } from "./support/accounts";

/*
 * The command line (apps/cli, W9) against the server with accounts: it signs in with a device code that Grace
 * confirms in her browser, calls capabilities as her, and its access ends with logout. No token is pasted anywhere.
 */

function cli(home: string, ...args: string[]) {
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

test("the command line signs in with a code Grace confirms on the page, works as her, and logs out (W9)", async ({ page, browser }) => {
  test.setTimeout(90_000);
  const home = mkdtempSync(join(tmpdir(), "workspace-cli-"));
  try {
    await signInAs(page, "Grace Hopper");
    await workIn(page);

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

    // What it makes is Grace's, through the same capability the page uses.
    const name = `From the terminal ${Date.now()}`;
    const made = cli(home, "call", "drive.folder.create", JSON.stringify({ name }));
    expect(await made.ended, made.errors()).toBe(0);
    const folder = JSON.parse(made.output()) as { id: string; name: string };
    expect(folder.name).toBe(name);
    const files = cli(home, "files");
    expect(await files.ended, files.errors()).toBe(0);
    expect(files.output()).toContain(name);
    // The organization's audit log says it was Grace, through the command line.
    const hedy = await (await browser.newContext()).newPage();
    await openTheOrganization(hedy);
    await visit(hedy, "#/admin/p/console.audit");
    await expect(hedy.getByRole("row", { name: /drive\.folder\.create/ }).first()).toContainText("Grace Hopper through Open Workspace CLI");
    // An administrative capability needs the grant to say so, which this one does not.
    const refused = cli(home, "call", "identity.client.list");
    expect(await refused.ended).toBe(1);
    expect(refused.errors()).toContain("identity.client.list was refused (forbidden)");

    // Logging out takes the access back; the folder goes too, so the next run finds the workspace as it was.
    const logout = cli(home, "logout");
    expect(await logout.ended, logout.errors()).toBe(0);
    const after = cli(home, "files");
    expect(await after.ended).toBe(1);
    expect(after.errors()).toContain("Not signed in");
    expect((await page.request.patch(`${PAGE}/workspace-api/files/${folder.id}`, { data: { trashedAt: Date.now() } })).ok()).toBe(true);
    expect((await page.request.delete(`${PAGE}/workspace-api/files/${folder.id}`)).ok()).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
