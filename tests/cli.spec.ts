import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { closeAccounts, PAGE, prepareAccounts, remove, visit } from "./support/accounts";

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

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

test("the command line signs in with a code Grace confirms on the page, works as her, reads its skills, edits a sheet, and logs out (W9, AGT-13)", async () => {
  test.setTimeout(90_000);
  const [hedy, page] = accounts;
  const home = mkdtempSync(join(tmpdir(), "workspace-cli-"));
  try {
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
    await visit(hedy, "#/admin/p/console.audit");
    await expect(hedy.getByRole("row", { name: /drive\.folder\.create/ }).first()).toContainText("Grace Hopper through Open Workspace CLI");
    // An administrative capability needs the grant to say so, which this one does not.
    const refused = cli(home, "call", "identity.client.list");
    expect(await refused.ended).toBe(4);
    expect(refused.errors()).toContain("forbidden: ");

    // Every capability is a command of its own, read from the catalog (X2): a folder, a file uploaded into it and
    // downloaded again, and the list as a table.
    const inner = cli(home, "drive", "folder", "create", `${name} inside`, "--folder", folder.id);
    expect(await inner.ended, inner.errors()).toBe(0);
    const innerFolder = JSON.parse(inner.output()) as { id: string; name: string; parentId: string };
    expect(innerFolder.parentId).toBe(folder.id);
    const source = join(home, "notes.txt");
    writeFileSync(source, "Written in a terminal.\n");
    const upload = cli(home, "files", "upload", source, "--folder", innerFolder.id);
    expect(await upload.ended, upload.errors()).toBe(0);
    const uploaded = JSON.parse(upload.output()) as { id: string; name: string; size: number };
    expect(uploaded).toMatchObject({ name: "notes.txt", size: 23 });
    const target = join(home, "back.txt");
    const download = cli(home, "files", "download", uploaded.id, "--to", target);
    expect(await download.ended, download.errors()).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("Written in a terminal.\n");
    const table = cli(home, "drive", "file", "list", "--table");
    expect(await table.ended, table.errors()).toBe(0);
    expect(table.output()).toMatch(/^id\b.*\bname\b/m);
    expect(table.output()).toContain("notes.txt");
    const help = cli(home, "drive", "folder", "create", "--help");
    expect(await help.ended, help.errors()).toBe(0);
    expect(help.output()).toContain("--name <string>  required");

    // A coding agent reads the skill from the server, written for its version, and edits a sheet without any list of
    // tools: the commands it names are the ones it runs (AGT-13).
    const version = (JSON.parse(readFileSync("package.json", "utf8")) as { version: string }).version;
    const skill = cli(home, "skills", "get", "core");
    expect(await skill.ended, skill.errors()).toBe(0);
    expect(skill.output()).toContain(`This is Open Workspace ${version}.`);
    expect(skill.output()).toContain("`open-workspace drive file list`");
    const sheet = cli(home, "office", "document", "create", "--kind", "sheet", "--name", `${name} budget`, "--folder", folder.id, "--data", JSON.stringify({ rows: [["Item", "Cost"]] }));
    expect(await sheet.ended, sheet.errors()).toBe(0);
    const book = JSON.parse(sheet.output()) as { id: string };
    const sheets = cli(home, "office", "sheet", "read", book.id);
    expect(await sheets.ended, sheets.errors()).toBe(0);
    const first = (JSON.parse(sheets.output()) as { sheets: { name: string }[] }).sheets[0].name;
    const written = cli(home, "office", "sheet", "write", book.id, "--sheet", first, "--cell", "A2", "--rows", JSON.stringify([["Pens", 2]]));
    expect(await written.ended, written.errors()).toBe(0);
    const read = cli(home, "office", "sheet", "read", book.id);
    expect(await read.ended, read.errors()).toBe(0);
    expect((JSON.parse(read.output()) as { values: unknown[][] }).values).toEqual([["Item", "Cost"], ["Pens", 2]]);

    // Logging out takes the access back; the folder goes too, so the next run finds the workspace as it was.
    const logout = cli(home, "logout");
    expect(await logout.ended, logout.errors()).toBe(0);
    const after = cli(home, "files");
    expect(await after.ended).toBe(3);
    expect(after.errors()).toContain("Not signed in");
    await remove(page, book.id, uploaded.id, innerFolder.id, folder.id);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
