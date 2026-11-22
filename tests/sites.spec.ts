import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { api, call, PAGE, signInAs, visit, workIn } from "./support/accounts";

const command = promisify(execFile);

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`static Sites editor, private preview and published address at ${viewport.width}×${viewport.height} (SAT-06, SAT-12, SAT-14)`, async ({ page, request, baseURL }) => {
    await page.setViewportSize(viewport);
    const temporary = await mkdtemp(join(tmpdir(), "workspace-site-"));
    try {
      const created = await request.post("/workspace-api/capabilities/sites.project.create", { data: { name: "Field guide" } });
      expect(created.ok(), await created.text()).toBe(true);
      const { id, version } = await created.json();
      const cli = (...args: string[]) => command(process.execPath, ["--experimental-strip-types", resolve("apps/cli/src/main.ts"), "sites", ...args], {
        env: { ...process.env, WORKSPACE_SERVER: baseURL, XDG_CONFIG_HOME: temporary },
      });
      await writeFile(join(temporary, "index.html"), `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head>
<body><h1>Field guide</h1><output id="info">Loading</output><script src="site.js"></script></body></html>`);
      await writeFile(join(temporary, "style.css"), "h1{color:rgb(12, 34, 56)}");
      await writeFile(join(temporary, "site.js"), 'window.workspace.info().then(info => { document.querySelector("output").textContent = info.name + " v" + info.version; });');
      await cli("push", temporary, "--site", id, "--base", String(version));
      await expect(cli("push", temporary, "--base", String(version))).rejects.toThrow(/version/i);
      await expect(cli("publish", temporary)).rejects.toThrow(/programs/i);

      await page.goto(`/#/file/${id}`);
      await expect(page.getByRole("button", { name: "Publish", exact: true })).toBeEnabled();
      await page.getByRole("button", { name: "Publish", exact: true }).click();
      const publish = page.getByRole("dialog", { name: "Publish to the web" });
      const address = `field-${id.slice(0, 12)}`;
      await publish.getByLabel("Web address").fill(address);
      await publish.getByRole("button", { name: "Publish", exact: true }).click();
      await expect(publish).toBeHidden();

      for (const path of [`/#/sites/preview/${id}/${version + 1}`, `/s/${address}`]) {
        const document = page.waitForResponse((response) => response.request().resourceType() === "document" && new URL(response.url()).pathname.startsWith("/t/"));
        await page.goto(path);
        const frameDocument = await document;
        expect(frameDocument.status()).toBe(200);
        expect(frameDocument.headers()["content-security-policy"].split("; ")).toContain(`frame-ancestors ${new URL(page.url()).origin}`);
        const iframe = page.locator("iframe.ss-frame");
        await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
        await expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer");
        expect(new URL((await iframe.getAttribute("src"))!).hostname).not.toBe(new URL(page.url()).hostname);
        const content = iframe.contentFrame();
        await expect(content.getByRole("heading", { name: "Field guide" })).toHaveCSS("color", "rgb(12, 34, 56)");
        await expect(content.locator("output")).toHaveText(`Field guide v${version + 1}`);
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
}

test("a publisher shares a release with two named viewers and the third stays outside (SAT-18)", async ({ page }) => {
  test.slow();
  await signInAs(page, "Ada Lovelace");
  await signInAs(page, "Hedy Lamarr");
  await workIn(page);
  await call(page, "organization.organization.update", { joinPolicy: "anyone" });
  const viewers = ["Grace Hopper", "Katherine Johnson"];
  for (const person of viewers) {
    await signInAs(page, person);
    await workIn(page);
  }
  await signInAs(page, "Ada Lovelace");
  await workIn(page);
  const { id } = await call<{ id: string }>(page, "sites.project.create", {
    name: "Members handbook", files: [{ path: "index.html", content: "<h1>Members handbook</h1>" }],
  });
  await visit(page, `#/file/${id}`);
  await page.getByRole("button", { name: "Share with others" }).click();
  const share = page.getByRole("dialog");
  await share.getByRole("button", { name: "Manage" }).click();
  const picker = share.getByRole("combobox", { name: "Add people and groups" });
  for (const name of viewers) {
    await picker.fill(name);
    await share.getByRole("option", { name: new RegExp(name) }).click();
  }
  await expect(share.getByRole("combobox", { name: "Role", exact: true })).toHaveValue("viewer");
  await share.getByRole("button", { name: "Share", exact: true }).click();
  await expect(share.getByText("Grace Hopper", { exact: true })).toBeVisible();
  await expect(share.getByText("Katherine Johnson", { exact: true })).toBeVisible();

  const address = `members-${id.slice(0, 12)}`;
  await call(page, "sites.release.publish", { site: id, address });
  for (const person of viewers) {
    await signInAs(page, person);
    await workIn(page);
    const documentRequest = page.waitForRequest((request) => request.resourceType() === "document" && new URL(request.url()).pathname.startsWith("/t/"));
    await page.goto(`${PAGE}/s/${address}`);
    const frameHeaders = await (await documentRequest).allHeaders();
    expect(frameHeaders.cookie ?? "").not.toMatch(/ow_session=/);
    expect(frameHeaders.authorization).toBeUndefined();
    await expect(page.locator("iframe.ss-frame").contentFrame().getByRole("heading", { name: "Members handbook" })).toBeVisible();
    const preview = await page.request.post(api("sites/frame"), { data: { site: id, version: 1 } });
    expect(preview.status()).toBe(403);
  }
  await signInAs(page, "Hedy Lamarr");
  await workIn(page);
  await page.goto(`${PAGE}/s/${address}`);
  await expect(page.getByRole("alert")).toContainText(/not been shared|no such site/i);
  await expect(page.locator("iframe.ss-frame")).toHaveCount(0);
});

test("a template follows the released navigation and an authored page keeps its own menu", async ({ page, request }) => {
  const create = await request.post("/workspace-api/capabilities/sites.project.create", { data: { name: "Handbook", template: "project" } });
  expect(create.ok(), await create.text()).toBe(true);
  const { id } = await create.json();
  const save = await request.post("/workspace-api/capabilities/sites.draft.update", {
    data: { site: id, baseVersion: 1,
      put: [{ path: "handmade.html", content: '<nav aria-label="Handmade"><a href="index.html">My own menu</a></nav>' }],
      settings: { navigation: [
        { label: "Documents", target: { page: "resources.html" } },
        { label: "Authored page", target: { page: "handmade.html" } },
      ] },
    },
  });
  expect(save.ok(), await save.text()).toBe(true);
  const publish = await request.post("/workspace-api/capabilities/sites.release.publish", { data: { site: id } });
  expect(publish.ok(), await publish.text()).toBe(true);
  await page.goto(`/s/${(await publish.json()).address}`);
  const navigation = page.getByRole("navigation", { name: "Navigation", exact: true });
  const content = page.locator("iframe.ss-frame").contentFrame();
  await expect(navigation.getByRole("link", { name: "Resources" })).toHaveCount(0);
  await navigation.getByRole("link", { name: "Documents" }).click();
  await expect(content.getByRole("heading", { name: "Resources", exact: true })).toBeVisible();
  await navigation.getByRole("link", { name: "Authored page" }).click();
  await expect(content.getByRole("link", { name: "My own menu" })).toBeVisible();
  await expect(navigation).toHaveCount(0);
});
