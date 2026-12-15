import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test, type Page } from "@playwright/test";
import { actions, cell, saved, SERVER, startEmpty } from "./support/workspace";

/*
 * Worktrees are off until an organization offers them (W12, AP5; AT-10): no entry of Drive or of an editor offers a
 * branch of a document, no command finds one that is ready, and the server refuses one when asked. An administrator
 * turns the switch on and off in Admin, and it is traced (AT-47). What a document's owner sees of
 * "Agent changes need review" is in agent-review.spec.ts.
 */

test.beforeEach(startEmpty);

const BRANCH = /worktree|branch/i;

/** The text of every menu of an editor's menu bar, opened one after another. */
async function menusOf(page: Page) {
  const texts: string[] = [];
  const bar = page.getByRole("menubar");
  const count = await bar.getByRole("menuitem").count();
  for (let index = 0; index < count; index++) {
    await bar.getByRole("menuitem").nth(index).click();
    texts.push(await page.getByRole("menu").first().innerText());
    await page.keyboard.press("Escape");
  }
  return texts.join("\n");
}

test("no entry offers a branch of a document, and the server refuses one (AT-10)", async ({ page, request }) => {
  test.setTimeout(90_000);
  await page.goto("/#/files");
  await page.getByRole("button", { name: "New", exact: true }).click();
  await expect(page.getByRole("menu").first()).toBeVisible();
  expect(await page.getByRole("menu").first().innerText()).not.toMatch(BRANCH);
  await page.keyboard.press("Escape");

  await page.goto("/#/doc");
  await page.getByRole("button", { name: /Blank document/ }).click();
  await saved(page);
  await page.locator(".univer-host canvas:visible").last().click({ position: { x: 320, y: 100 } });
  await page.keyboard.type("Worktree check");
  await saved(page);
  const menus = await menusOf(page);
  expect(menus).toMatch(/Version history/);
  expect(menus).not.toMatch(BRANCH);

  await page.goto("/#/files");
  await actions(page, "Untitled document").click();
  expect(await page.getByRole("menu").first().innerText()).not.toMatch(BRANCH);
  await page.keyboard.press("Escape");
  await expect(cell(page, "Untitled document")).toBeVisible();

  const refused = await request.post("/workspace-api/capabilities/office.worktree.list", { data: { id: "any" } });
  expect(refused.status()).toBe(403);
  expect((await refused.json()).code).toBe("not_enabled");
});


test("the CLI lists the worktree commands as not enabled and refuses an old branch command (AT-10)", async () => {
  const directory = await mkdtemp(join(tmpdir(), "worktree-cli-"));
  const cli = (args: string[]) => promisify(execFile)(process.execPath, [
    "--experimental-strip-types", "apps/cli/src/main.ts", ...args,
  ], { env: { ...process.env, XDG_CONFIG_HOME: directory, WORKSPACE_SERVER: SERVER } });
  try {
    const { stdout } = await cli(["capabilities"]);
    expect(stdout).toContain("drive.file.list");
    // The worktrees' commands are listed as what they are here: not enabled, with the reason.
    const branches = stdout.split("\n").filter((line) => BRANCH.test(line));
    expect(branches.filter((line) => !/not_enabled: Your organization does not offer worktrees/.test(line))).toEqual([]);
    await expect(cli(["worktree", "branch", "merge"])).rejects.toThrow(/is not a command/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Admin turns the offer of worktrees on and off, live and traced (AT-47)", async ({ page, request }) => {
  await page.goto("/#/admin/features");
  const setting = page.getByRole("region", { name: "Offer worktrees" });
  await expect(setting.locator(".ad-value")).toHaveText("Off");
  const list = () => request.post("/workspace-api/capabilities/office.worktree.list", { data: { id: "any" } });
  expect((await (await list()).json()).code).toBe("not_enabled");
  try {
    await setting.getByRole("button", { name: "Change" }).click();
    await setting.getByRole("checkbox").check();
    await setting.getByRole("button", { name: "Save" }).click();
    await expect(setting.locator(".ad-source")).toContainText("Set for this organization");
    await expect(setting.locator(".ad-value")).toHaveText("On");
    // The server follows at once: it now looks for the file instead of refusing the feature.
    expect((await (await list()).json()).code).toBe("not_found");
    await page.reload();
    await expect(setting.locator(".ad-value")).toHaveText("On");
  } finally {
    await page.reload();
    await setting.getByRole("button", { name: "Use the inherited value" }).click();
    await expect(setting.locator(".ad-source")).toContainText("Default");
    await expect(setting.locator(".ad-value")).toHaveText("Off");
  }
  expect((await (await list()).json()).code).toBe("not_enabled");
});
