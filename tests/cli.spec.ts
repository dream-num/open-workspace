import { cli, installCli, signInCli } from "./support/cli";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, PAGE, prepareAccounts, remove, visit } from "./support/accounts";

/*
 * The command line (apps/cli, W9) against the server with accounts: it signs in with a device code that Grace
 * confirms in her browser, calls capabilities as her, and its access ends with logout. No token is pasted anywhere.
 */

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

test("the command line signs in with a code Grace confirms on the page, works as her, reads its skills, edits a sheet, and logs out (W9, AGT-13)", async () => {
  test.setTimeout(90_000);
  const [hedy, page] = accounts;
  const home = mkdtempSync(join(tmpdir(), "workspace-cli-"));
  try {
    installCli(home);
    await signInCli(home, page);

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

test("GAT-13: instants, dates and local times go through the command line as their own types, and what is shown is not read back", async () => {
  test.setTimeout(90_000);
  const [, page] = accounts;
  const home = mkdtempSync(join(tmpdir(), "workspace-cli-"));
  try {
    installCli(home);
    await signInCli(home, page);
    // A local time and its zone in, an instant out: each in its own field, in its own form.
    const resolved = cli(home, "call", "calendar.time.resolve", JSON.stringify({ local: "2026-11-20T09:00", timeZone: "Asia/Tokyo" }));
    expect(await resolved.ended, resolved.errors()).toBe(0);
    const answer = JSON.parse(resolved.output()) as { kind: string; local: string; instant: string; timeZone: string; offsetSeconds: number };
    expect(answer).toMatchObject({ kind: "exact", local: "2026-11-20T09:00:00", instant: "2026-11-20T00:00:00.000Z", timeZone: "Asia/Tokyo", offsetSeconds: 32_400 });
    // What came out goes back in as it is, as flags of the capability's own command, and gives back what went in.
    const back = cli(home, "calendar", "time", "resolve", "--instant", answer.instant, "--time-zone", "Asia/Tokyo");
    expect(await back.ended, back.errors()).toBe(0);
    expect(JSON.parse(back.output())).toMatchObject({ kind: "local", local: answer.local, instant: answer.instant });
    // A date is a day with bounds in a zone, never a midnight.
    const day = cli(home, "calendar", "time", "resolve", "--date", "2026-03-08", "--time-zone", "America/New_York");
    expect(await day.ended, day.errors()).toBe(0);
    expect(JSON.parse(day.output())).toMatchObject({ kind: "day", date: "2026-03-08", start: "2026-03-08T05:00:00.000Z", end: "2026-03-09T04:00:00.000Z" });
    // A time the clocks skip comes back with the reason and the choice, not with a guess.
    const skipped = cli(home, "calendar", "time", "resolve", "--local", "2026-03-08T02:30", "--time-zone", "America/New_York");
    expect(await skipped.ended, skipped.errors()).toBe(0);
    expect(JSON.parse(skipped.output())).toMatchObject({ kind: "skipped", shiftedForward: { local: "2026-03-08T03:30:00", instant: "2026-03-08T07:30:00.000Z" } });
    // Display text and one kind given for another are refused.
    for (const wrong of [["--date", "Mar 8, 2026"], ["--instant", "2026-03-08T02:30:00"], ["--local", "2026-03-08T02:30:00Z"]]) {
      const refused = cli(home, "calendar", "time", "resolve", ...wrong, "--time-zone", "America/New_York");
      expect(await refused.ended, wrong.join(" ")).not.toBe(0);
      expect(refused.errors(), wrong.join(" ")).toContain("invalid_input");
    }
    const logout = cli(home, "logout");
    expect(await logout.ended, logout.errors()).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("LAT-11: a to-do is made from the terminal as Grace with todos item create --title --due, and the audit names the command line", async () => {
  test.setTimeout(90_000);
  const [hedy, page] = accounts;
  const home = mkdtempSync(join(tmpdir(), "workspace-cli-"));
  try {
    installCli(home);
    await signInCli(home, page);
    const title = `Send the contract ${Date.now()}`;
    const made = cli(home, "todos", "item", "create", "--title", title, "--due", "2026-11-25");
    expect(await made.ended, made.errors()).toBe(0);
    const todo = JSON.parse(made.output()) as { id: string; title: string; state: string; due: { date: string }; owner: { id: string }; createdBy: { kind: string; name: string } };
    expect(todo).toMatchObject({ title, state: "open", due: { date: "2026-11-25" }, createdBy: { kind: "app", name: "Open Workspace CLI" } });
    // It is in her list, read back over the same command line.
    const listed = cli(home, "todos", "item", "list", "--view", "open");
    expect(await listed.ended, listed.errors()).toBe(0);
    expect(listed.output()).toContain(todo.id);
    await visit(hedy, "#/admin/p/console.audit");
    await expect(hedy.getByRole("row", { name: /todos\.item\.create/ }).first()).toContainText("Grace Hopper through Open Workspace CLI");
    // Deleting cannot be undone, so the command line, an app acting for Grace, asks her first (AGP-031, AGP-034). Run
    // without a person at the terminal it ends at once, saying where she approves and the key to run it again with.
    const asked = cli(home, "todos", "item", "delete", todo.id);
    expect(await asked.ended, asked.errors()).toBe(16);
    const request = /\(request ([0-9a-f-]{36})\)/.exec(asked.errors())?.[1];
    const key = /--key (cli-[0-9a-f-]{36})/.exec(asked.errors())?.[1];
    expect(request, asked.errors()).toBeTruthy();
    expect(key, asked.errors()).toBeTruthy();
    expect(asked.errors()).toContain(`You must approve this yourself before it runs: open ${PAGE}/#/requests/${request}`);
    // Run again with that key, it waits while she approves on the page, then deletes the to-do once.
    const removed = cli(home, "todos", "item", "delete", todo.id, "--key", key!, "--wait", "60");
    await expect.poll(() => removed.errors(), { timeout: 20_000 }).toContain("Waiting for your decision.");
    await call(page, "workspace.request.decide", { id: request, decision: "approve" });
    expect(await removed.ended, removed.errors()).toBe(0);
    expect(JSON.parse(removed.output())).toEqual({ item: todo.id, deleted: true });
    // It is gone, and the same command under the same key does nothing again: it answers what it answered (#483).
    const after = cli(home, "todos", "item", "list", "--view", "open");
    expect(await after.ended, after.errors()).toBe(0);
    expect(after.output()).not.toContain(todo.id);
    const again = cli(home, "todos", "item", "delete", todo.id, "--key", key!);
    expect(await again.ended, again.errors()).toBe(0);
    expect(JSON.parse(again.output())).toEqual({ item: todo.id, deleted: true });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Grace trusts the terminal for a day when she confirms its sign-in: what asked her first runs at once until she stops trusting it in My agents (K1)", async () => {
  test.setTimeout(120_000);
  const [, page] = accounts;
  const home = mkdtempSync(join(tmpdir(), "workspace-cli-"));
  try {
    installCli(home);
    await signInCli(home, page, "1 day");
    // The terminal says until when it is trusted.
    const status = cli(home, "status");
    expect(await status.ended, status.errors()).toBe(0);
    expect(status.output()).toContain("through Open Workspace CLI.");
    expect(status.output()).toMatch(/This terminal is trusted until \d{4}-\d{2}-\d{2}T/);
    // Deleting cannot be undone: trusted, the terminal is not asked to wait for her, and it is done once.
    const made = cli(home, "todos", "item", "create", "--title", `Trusted ${Date.now()}`);
    expect(await made.ended, made.errors()).toBe(0);
    const todo = JSON.parse(made.output()) as { id: string };
    const removed = cli(home, "todos", "item", "delete", todo.id);
    expect(await removed.ended, removed.errors()).toBe(0);
    expect(JSON.parse(removed.output())).toEqual({ item: todo.id, deleted: true });

    // My agents shows the trust on the command line's card, and she stops it there.
    await visit(page, "#/agents");
    const card = page.getByRole("region", { name: "Open Workspace CLI", exact: true }).filter({ hasText: "Trusted until" });
    await expect(card).toHaveCount(1);
    await expect(card.getByText(/^Trusted until /)).toBeVisible();
    await card.getByRole("button", { name: /^Stop trusting Open Workspace CLI's terminal in / }).click();
    await expect(page.getByRole("region", { name: "Open Workspace CLI", exact: true }).filter({ hasText: "Trusted until" })).toHaveCount(0);

    // From the next call it asks her first again.
    const again = cli(home, "todos", "item", "create", "--title", `Untrusted ${Date.now()}`);
    expect(await again.ended, again.errors()).toBe(0);
    const asked = cli(home, "todos", "item", "delete", (JSON.parse(again.output()) as { id: string }).id);
    expect(await asked.ended, asked.errors()).toBe(16);
    const untrusted = cli(home, "status");
    expect(await untrusted.ended, untrusted.errors()).toBe(0);
    expect(untrusted.output()).toContain("Not trusted:");
    const logout = cli(home, "logout");
    expect(await logout.ended, logout.errors()).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
