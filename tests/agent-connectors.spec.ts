import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "@playwright/test";

const iconUrl = "https://icons.example/research.png";
const card = {
  name: "Research assistant", description: "<b>Research notes</b>", version: "2.0", iconUrl,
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
    await expect(main.locator("dd b, dd img, dd a")).toHaveCount(0);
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
      await main.getByRole("radio", { name: "Everyone in the organization" }).check();
      await main.getByRole("checkbox", { name: "Chat" }).check();
      await main.getByRole("button", { name: "Save" }).click();
      await expect(main.getByText("Everyone", { exact: true })).toBeVisible();
      await expect(main.getByText("Chat", { exact: true })).toBeVisible();

      await publish("3.0");
      await main.getByRole("button", { name: "Read again" }).click();
      const why = "The agent’s card changed. Review it again before anyone can use it.";
      await expect(main.getByRole("status")).toHaveText(why);
      await main.getByRole("link", { name: "Connections", exact: true }).click();
      const row = main.getByRole("row").filter({ has: page.getByRole("link", { name: card.name }) });
      await expect(row).toContainText("Changed and held");
      await expect(row).toContainText(why);
      await row.getByRole("button", { name: "Actions" }).click();
      await page.getByRole("menuitem", { name: "View details" }).click();
      await expect(main.getByRole("status")).toHaveText(why);
      await expect(main.getByText("3.0", { exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
      expect(iconRequests).toEqual([]);
    } finally {
      expect((await request.post(api + "remove", { data: { id } })).ok()).toBe(true);
    }
  });
}
