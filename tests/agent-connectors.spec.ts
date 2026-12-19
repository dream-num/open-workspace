import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { resetPreferences, setLanguage } from "./support/localization";

const iconUrl = "https://icons.example/research.png";
const card = {
  name: "<img src=x onerror=alert(1)>", description: "<b>Research notes</b>", version: "2.0", iconUrl,
  provider: { organization: "Research team", url: "https://research.example" },
  supportedInterfaces: [{ url: "https://agents.example/research", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: {}, defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"],
  skills: [{ id: "reports", name: "Find reports", description: "Finds public research reports.", tags: [] }],
};

let origin: string, address: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  directory = await mkdtemp(join(tmpdir(), "workspace-agent-browser-"));
  child = fork(resolve("tests/support/agent-card-server.mjs"), [directory], { execArgv: ["--experimental-strip-types"] });
  exited = once(child, "exit");
  const [ready] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("Agent fixture exited before listening"); })]);
  ({ origin, address } = ready);
});
test.afterAll(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function publish(version: string) {
  const ready = once(child, "message");
  child.send({ card: { ...card, version } });
  await ready;
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`AGP-081 to AGP-083: review an outside agent and its audience at ${viewport.width}×${viewport.height}`, async ({ page, request }) => {
    await page.setViewportSize(viewport);
    const iconRequests: string[] = [];
    await page.route(iconUrl, (route) => { iconRequests.push(route.request().url()); return route.abort(); });
    await publish("2.0");
    const list = origin + "/#/admin/p/automation.connectors";
    await page.goto(list);
    await page.getByRole("button", { name: "Add a connector" }).click();
    const add = page.getByRole("dialog");
    await add.getByLabel("Kind").selectOption("agent");
    await add.getByLabel("Agent address").fill(address);
    await add.getByRole("button", { name: "Add", exact: true }).click();

    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { name: card.name })).toBeVisible();
    await expect(main.getByText("Waiting for review", { exact: true })).toBeVisible();
    await expect(main.getByText(card.description, { exact: true })).toBeVisible();
    await expect(main.locator("h1 img, dd b, dd img, dd a")).toHaveCount(0);
    const id = new URL(page.url()).hash.split("/").pop()!;
    const api = origin + "/workspace-api/capabilities/automation.admin.connector.";
    try {
      // Another administrator reads a newer card while this reviewer has the first version on screen.
      await publish("2.1");
      expect((await request.post(api + "refresh", { data: { id } })).ok()).toBe(true);
      await main.getByRole("button", { name: "Allow", exact: true }).click();
      await expect(main.getByRole("alert")).toContainText("The card changed while you were reviewing it");
      await expect(main.getByText("2.1", { exact: true })).toBeVisible();
      await main.getByRole("button", { name: "Allow", exact: true }).click();
      await expect(main.getByText("Allowed", { exact: true })).toBeVisible();

      await main.getByRole("link", { name: "Change audience" }).click();
      const bar = page.getByRole("banner");
      await expect(bar).toHaveText("Change audience");
      await expect(bar).toHaveCSS("font-size", "22px");
      await expect(page.getByRole("navigation")).toHaveCount(0);
      await bar.getByRole("link", { name: "Back" }).click();
      await expect(main.getByRole("heading", { name: card.name })).toBeVisible();
      await main.getByRole("link", { name: "Change audience" }).click();
      await main.getByRole("radio", { name: "Everyone in the organization" }).check();
      await main.getByRole("checkbox", { name: "Chat" }).check();
      await main.getByRole("button", { name: "Save" }).click();
      await expect(main.getByText("Everyone", { exact: true })).toBeVisible();
      await expect(main.getByText("Chat", { exact: true })).toBeVisible();

      await publish("3.0");
      await main.getByRole("button", { name: "Read again" }).click();
      const why = "The agent’s card changed. Review it again before anyone can use it.";
      await expect(main.getByRole("status")).toHaveText(why);
      await main.getByRole("link", { name: "Outside services and agents", exact: true }).click();
      const row = main.getByRole("row").filter({ has: page.getByRole("link", { name: card.name }) });
      await expect(row.getByRole("link", { name: card.name, exact: true })).toHaveText(card.name);
      await expect(row.locator("img")).toHaveCount(0);
      const kindFilter = main.getByRole("button", { name: "Kind", exact: true });
      await expect(kindFilter).toHaveCSS("width", "100px");
      await expect(kindFilter).toHaveCSS("height", viewport.width === 390 ? "44px" : "32px");
      await expect(kindFilter).toHaveCSS("font-weight", "500");
      await kindFilter.click();
      await page.getByRole("menuitemradio", { name: "Agent", exact: true }).click();
      await expect(row).toContainText("Changed and held");
      await expect(row).toContainText(why);
      await expect(row.getByRole("button")).toHaveCount(1);
      const actions = row.getByRole("button", { name: "Actions" });
      if (viewport.width === 390) await expect(actions).toHaveCSS("height", "44px");
      await actions.click();
      const menu = page.getByRole("menu");
      const entries = menu.locator('[role="menuitem"], [role="separator"]');
      await expect(entries).toHaveText(["Change audience", "View details", "", "Turn off"]);
      await expect(entries.nth(2)).toHaveRole("separator");
      await menu.getByRole("menuitem", { name: "Turn off" }).click();
      await expect(row.getByRole("cell", { name: "Off", exact: false })).toContainText("Off");
      await actions.click();
      await expect(entries).toHaveText(["Change audience", "View details", "", "Turn on"]);
      await menu.getByRole("menuitem", { name: "Turn on" }).click();
      await expect(row).toContainText("Changed and held");

      await actions.click();
      await menu.getByRole("menuitem", { name: "Change audience" }).click();
      await bar.getByRole("link", { name: "Back" }).click();
      await expect(row).toBeVisible();
      for (const choice of ["Nobody", "Chosen people and groups"]) {
        await actions.click();
        await menu.getByRole("menuitem", { name: "Change audience" }).click();
        await main.getByRole("radio", { name: choice }).check();
        if (choice === "Chosen people and groups") await main.getByRole("checkbox", { name: "Local user" }).check();
        await main.getByRole("button", { name: "Save" }).click();
        await expect(row.getByRole("cell", { name: choice === "Nobody" ? "Nobody" : "1 people, 0 groups", exact: true })).toBeVisible();
      }
      await actions.click();
      await menu.getByRole("menuitem", { name: "View details" }).click();
      await expect(main.getByRole("status")).toHaveText(why);
      await expect(main.getByText("3.0", { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
      expect(iconRequests).toEqual([]);
    } finally {
      expect((await request.post(api + "remove", { data: { id } })).ok()).toBe(true);
    }
  });
}

test("shows the Connections catalog and Add agent dialog in Chinese", async ({ page, request }) => {
  await setLanguage(request, "zh-CN");
  try {
    await page.goto("/#/admin/p/automation.connectors");
    const main = page.getByRole("main");
    await expect(main.getByText("还没有连接器。")).toBeVisible();
    await expect(main.getByText("已验证的搜索与网页读取预设")).toBeVisible();
    await expect.poll(async () => (await main.innerText()).replace(/\b(?:MCP|Tavily|Exa|Brave|Parallel)\b/g, "")).not.toMatch(/[a-z]/i);
    await main.getByRole("button", { name: "添加连接器" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("类型").selectOption("agent");
    await expect(dialog.getByLabel("智能体地址")).toBeVisible();
    expect((await dialog.innerText()).replace(/\b(?:MCP|HTTP|REST)\b/g, "")).not.toMatch(/[a-z]/i);
  } finally {
    await resetPreferences({ request });
  }
});
