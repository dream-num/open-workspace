import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { api, call, closeAccounts, PAGE, prepareAccounts, remove, signInAs, visit, workIn } from "./support/accounts";

import { cli, signInCli } from "./support/cli";

const command = promisify(execFile);

test("the Sites editor adds and switches pages from the canvas and keeps appearance in Settings", async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const created = await request.post("/workspace-api/capabilities/sites.project.create", { data: { name: "Measures", files: [{ path: "index.html", content: '<meta name="workspace-navigation" content="managed"><h1>Home</h1>' }] } });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = await created.json();
  await page.goto(`/#/file/${id}`);
  const selector = page.getByRole("combobox", { name: "Page", exact: true });
  await expect(page.getByRole("tab", { name: "Insert" })).toHaveCount(0);
  const homeActions = page.getByRole("button", { name: "Actions for Home" });
  await expect(selector).toHaveValue("index.html");
  await expect(homeActions).toHaveCount(0);
  const newPage = page.getByRole("button", { name: "New page" });
  await newPage.focus();
  await page.keyboard.press("Enter");
  const pageName = page.getByRole("textbox", { name: "Page name" });
  await pageName.fill("Review schedule");
  await pageName.press("Enter");
  await expect(page.frameLocator("iframe.ss-frame").getByRole("heading", { name: "Review schedule" })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "New page" })).toBeHidden();
  await expect(selector).toHaveValue("review-schedule.html");
  await page.reload();
  await expect(selector).toHaveValue("review-schedule.html");
  await page.getByRole("button", { name: "Actions for Review schedule" }).click();
  const actions = page.getByRole("dialog", { name: "Actions for Review schedule" });
  await expect(actions.getByRole("button")).toHaveText(["Remove from site menu", "Delete"]);
  await page.keyboard.press("Escape");
  await selector.selectOption("index.html");
  await expect(page.frameLocator("iframe.ss-frame").getByRole("heading", { name: "Review schedule" })).toHaveCount(0);
  await homeActions.click();
  await page.getByRole("button", { name: "Add to site menu" }).click();
  const siteMenu = page.getByRole("navigation", { name: "Navigation", exact: true });
  await expect(siteMenu.getByRole("link", { name: "Home" })).toBeVisible();
  await homeActions.click();
  await page.getByRole("button", { name: "Remove from site menu" }).click();
  await expect(siteMenu.getByRole("link", { name: "Review schedule" })).toBeVisible();
  await expect(siteMenu.getByRole("link", { name: "Home" })).toHaveCount(0);
  await page.locator('.ss-icon[aria-label="Settings"]').click();
  const settings = page.getByRole("dialog", { name: "Settings" });
  await expect(settings).toHaveCSS("width", "707px");
  const section = settings.getByRole("button", { name: "Navigation" });
  await expect(section).toHaveCSS("height", "48px");
  await expect(section).toHaveCSS("width", "256px");
  await settings.getByRole("button", { name: "Appearance", exact: true }).click();
  const theme = settings.getByLabel("Themes", { exact: true });
  const selected = await theme.selectOption({ index: 1 });
  await settings.getByRole("button", { name: "Save", exact: true }).click();
  await expect(settings).toBeHidden();
  const updated = await request.post("/workspace-api/capabilities/sites.project.get", { data: { site: id } });
  expect((await updated.json()).theme.name).toBe(selected[0]);
  await selector.selectOption("review-schedule.html");
  await page.getByRole("button", { name: "Actions for Review schedule" }).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(selector).toHaveValue("index.html");
  await expect(homeActions).toHaveCount(0);
});

test("inserting an embed in Edit HTML keeps the editor's text and only changes the page on Save", async ({ page, request }) => {
  const created = await request.post("/workspace-api/capabilities/sites.project.create", {
    data: { name: "Handbook", files: [{ path: "index.html", content: "<main><h1>Handbook</h1></main>" }] },
  });
  expect(created.ok()).toBe(true);
  const { id } = await created.json();
  await page.goto(`/#/file/${id}`);
  const edit = page.getByRole("button", { name: "Edit HTML" });
  const source = page.getByRole("textbox", { name: "HTML of index.html" });
  const embed = page.getByRole("button", { name: "Embed", exact: true });
  await expect(embed).toHaveCount(0);
  for (const action of ["Cancel", "Save"]) {
    await expect(edit).toHaveAttribute("aria-expanded", "false");
    await edit.click();
    await expect(edit).toHaveAttribute("aria-expanded", "true");
    await expect(source).not.toHaveValue(/Opening hours/);
    await source.fill("<main><h1>Handbook</h1><p>Opening hours</p></main>");
    await embed.click();
    const dialog = page.getByRole("dialog", { name: "Embed from the web" });
    await dialog.getByRole("tab", { name: "Embed code" }).click();
    await dialog.getByRole("textbox", { name: "Embed code" }).fill("<p>Weekdays</p>");
    await dialog.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(source).toHaveValue(/Opening hours<\/p><p>Weekdays/);
    await page.getByRole("button", { name: action, exact: true }).click();
    await expect(source).toHaveCount(0);
  }
  await page.reload();
  const frame = page.frameLocator("iframe.ss-frame");
  await expect(frame.getByText("Opening hours")).toBeVisible();
  await expect(frame.getByText("Weekdays")).toBeVisible();
});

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
      await writeFile(join(temporary, "index.html"), `<!doctype html><html><head><meta name="ai-generated-content" content="true"><link rel="stylesheet" href="style.css"></head>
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
      // Google Sites' publish dialog is 500px wide; on a phone the dialog keeps 16px from the edges.
      await expect(publish).toHaveCSS("width", viewport.width === 1440 ? "500px" : "358px");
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
        await expect(content.locator("meta[name=ai-generated-content]")).toHaveCount(1);
        await expect(content.locator("[data-open-workspace-ai-banner]")).toHaveCount(0);
        const attribution = page.getByRole("contentinfo").filter({ hasText: "Contains AI-generated content" });
        if (path.startsWith("/s/")) await expect(attribution).toBeVisible();
        else await expect(attribution).toHaveCount(0);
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
  const viewers = [
    { name: "Grace Hopper", email: "grace@example.com" },
    { name: "Katherine Johnson", email: "katherine@example.com" },
  ];
  for (const { name } of viewers) {
    await signInAs(page, name);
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
  for (const { name, email } of viewers) {
    await picker.fill(email);
    await share.getByRole("option", { name: `${name} ${email}`, exact: true }).click();
  }
  await expect(share.getByRole("combobox", { name: "Role", exact: true })).toHaveValue("viewer");
  await share.getByRole("button", { name: "Share", exact: true }).click();
  // The selected names also appear before the grants are saved. Wait for the server-backed list.
  for (const { name } of viewers) {
    const member = share.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
    await expect(member.getByRole("combobox")).toHaveValue("viewer");
  }

  const address = `members-${id.slice(0, 12)}`;
  await call(page, "sites.release.publish", { site: id, address });
  for (const { name } of viewers) {
    await signInAs(page, name);
    await workIn(page);
    const documentRequest = page.waitForRequest((request) => request.resourceType() === "document" && new URL(request.url()).pathname.startsWith("/t/"));
    await page.goto(`${PAGE}/s/${address}`);
    const frameHeaders = await (await documentRequest).allHeaders();
    expect(frameHeaders.cookie ?? "").not.toMatch(/ow_session=/);
    expect(frameHeaders.authorization).toBeUndefined();
    await expect(page.locator("iframe.ss-frame").contentFrame().getByRole("heading", { name: "Members handbook" })).toBeVisible();
    // The page that holds a Site lets a frame go nowhere but the workspace and the Sites origin: a frame that sends
    // itself to another address is stopped there, so an address cannot carry out what a Site's visitor may read.
    const stopped = await page.evaluate(() => new Promise<string>((resolve) => {
      document.addEventListener("securitypolicyviolation", (event) => resolve(`${event.violatedDirective} ${event.blockedURI}`), { once: true });
      const frame = document.createElement("iframe");
      frame.src = URL.createObjectURL(new Blob(['<script>location.href = "http://127.0.0.1:9/?carried=1"</scr' + "ipt>"], { type: "text/html" }));
      document.body.append(frame);
      setTimeout(() => resolve("not stopped"), 5000);
    }));
    expect(stopped).toMatch(/^frame-src http:\/\/127\.0\.0\.1:9/);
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

test("an employee pushes media with the signed-in CLI and publishes under the organization's program setting (SAT-14)", async ({ browser }) => {
  test.setTimeout(90_000);
  const accounts = await prepareAccounts(browser, "Grace Hopper");
  const [admin, employee] = accounts;
  const folder = await mkdtemp(join(tmpdir(), "workspace-cli-submission-"));
  const profile = await mkdtemp(join(tmpdir(), "workspace-cli-profile-"));
  const setting = "sites.programsPublish";
  const settings = () => call<{ key: string; own?: { version: number; value: boolean } }[]>(admin, "admin.setting.list", { scope: "organization" });
  const before = (await settings()).find((entry) => entry.key === setting)?.own;
  const change = async (value?: boolean) => {
    const current = (await settings()).find((entry) => entry.key === setting)?.own;
    await call(admin, "admin.setting.change", { key: setting, expectedVersion: current?.version ?? 0, ...(value === undefined ? {} : { value }) });
  };
  const made: string[] = [];
  try {
    await signInCli(profile, employee);
    const project = await call<{ id: string; version: number }>(employee, "sites.project.create", { name: "Editorial handbook" });
    made.push(project.id);
    const drawing = "badge.svg";
    // A 32 by 32 VP8 clip exercises the browser's actual media decoder.
    const clip = "brief.webm";
    await writeFile(join(folder, clip), Buffer.from(
      "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwH/////////EU2bdKtNu4tTq4QVSalmU6yBoU27" +
      "i1OrhBZUrmtTrIHLTbuMU6uEElTDZ1OsggEc7AEAAAAAAABoAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" +
      "AAAVSalmpSrXsYMPQkBNgIxMYXZmNjEuMS4xMDBXQYxMYXZmNjEuMS4xMDAWVK5rzK4BAAAAAAAAQ9eBAXPFiIfZxFpY" +
      "4Si7nIEAIrWcg3VuZIiBAIaFVl9WUDiDgQEj44OEC+vCAOCUsIEguoEgmoECVbCIVbeBAlW4gQISVMNn1nNzn2PAgGfI" +
      "mUWjh0VOQ09ERVJEh4xMYXZmNjEuMS4xMDBzc7FjwItjxYiH2cRaWOEou2fIoEWjh0VOQ09ERVJEh5NMYXZjNjEuMy4x" +
      "MDAgbGlidnB4H0O2dUC+54EAo7aBAACAkAIAnQEqIAAgAABHCIWFiIWEiAICAnWqAgf5Ikwg/vwp0brjHaq/+ysf+lY/" +
      "9Kx+5QCjo4EAyADxAQAFEKwAGAzQz5DblHABwAD+u4x2f9CjZRMOaSAAo5eBAZAA0QEABRCsABgAHkAv9AAJQIDkQKOV" +
      "gQJYALEBAAUQrAAYABhYL/QACHAAo6yBAyCAcAIAnQEqIAAgAAQHCIWFiIWEiBWCAnTyxnw5aAD+7HDSr1eZTaRBAA==", "base64"));
    await writeFile(join(folder, drawing), '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="11"><rect width="17" height="11"/></svg>');
    await writeFile(join(folder, "index.html"), "<main><h1>Handbook</h1></main>");
    const push = cli(profile, "sites", "push", folder, "--site", project.id, "--upload");
    expect(await push.ended, push.errors()).toBe(0);
    const draft = await call<{ version: number; files: { path: string; driveFile?: string }[] }>(employee, "sites.project.get", { site: project.id });
    const image = draft.files.find((file) => file.path === drawing)?.driveFile;
    const video = draft.files.find((file) => file.path === clip)?.driveFile;
    expect(image).toBeTruthy();
    expect(video).toBeTruthy();
    made.push(image!, video!);
    // Keep the uploaded Drive image, then attach it anew from the HTML editor.
    await call(employee, "sites.draft.update", { site: project.id, baseVersion: draft.version, remove: [drawing] });
    await visit(employee, `#/file/${project.id}`);
    await employee.getByRole("button", { name: "Edit HTML" }).click();
    await employee.getByRole("button", { name: "Images", exact: true }).click();
    const picker = employee.getByRole("dialog", { name: "Insert image" });
    await employee.locator(`[role="option"][data-file="${image}"]`).dblclick();
    await picker.getByLabel("Alt text").fill("Department badge");
    await picker.getByRole("button", { name: "Insert", exact: true }).click();
    const source = employee.getByRole("textbox", { name: "HTML of index.html" });
    await expect(source).toHaveValue(/Department badge/);
    const beforeSave = await call<{ files: { driveFile?: string }[] }>(employee, "sites.project.get", { site: project.id });
    expect(beforeSave.files.some(file => file.driveFile === image)).toBe(false);
    await employee.getByRole("button", { name: "Drive video", exact: true }).click();
    const videos = employee.getByRole("dialog", { name: "Insert video from Drive" });
    await employee.locator(`[role="option"][data-file="${video}"]`).dblclick();
    await videos.getByLabel("Video description").fill("Department briefing");
    await videos.getByRole("button", { name: "Insert", exact: true }).click();
    await employee.getByRole("button", { name: "Save", exact: true }).click();
    const frame = employee.locator("iframe.ss-frame").contentFrame();
    await expect(frame.getByRole("img", { name: "Department badge" })).toBeVisible();
    expect(await frame.getByRole("img", { name: "Department badge" }).evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(17);
    const player = frame.getByLabel("Department briefing");
    await expect.poll(() => player.evaluate(el => (el as HTMLVideoElement).videoWidth)).toBe(32);
    await player.evaluate(async el => { const video = el as HTMLVideoElement; video.muted = true; await video.play(); });
    await expect.poll(() => player.evaluate(el => (el as HTMLVideoElement).currentTime)).toBeGreaterThan(0);
    await employee.getByRole("button", { name: "Publish", exact: true }).click();
    const review = employee.getByRole("dialog", { name: "Publish to the web" });
    await expect(review.getByRole("heading", { name: "Drive media included in this release" })).toBeVisible();
    await expect(review.getByText(clip, { exact: false })).toBeVisible();
    await review.getByRole("button", { name: "Cancel", exact: true }).click();
    if (before?.value) await change(false);
    const refused = cli(profile, "sites", "publish", folder);
    expect(await refused.ended).toBe(4);
    expect(refused.errors()).toContain("programs");
    await change(true);
    const publish = cli(profile, "sites", "publish", folder);
    expect(await publish.ended, publish.errors()).toBe(0);
    const published = await call<{ publishedUrl: string }>(employee, "sites.project.get", { site: project.id });
    await employee.goto(new URL(published.publishedUrl, PAGE).href);
    const releasedVideo = employee.locator("iframe.ss-frame").contentFrame().getByLabel("Department briefing");
    await expect.poll(() => releasedVideo.evaluate(el => (el as HTMLVideoElement).videoWidth)).toBe(32);
    const audit = await call<{ actor: { name: string }; delegation?: { name: string }; outcome: string; resource?: { id: string } }[]>(admin,
      "admin.audit.list", { capability: "sites.release.publish" });
    expect(audit.some((entry) => entry.outcome === "done" && entry.actor.name === "Grace Hopper" && entry.delegation?.name === "Open Workspace CLI")).toBe(true);
  } finally {
    try { await change(before?.value); if (made.length) await remove(employee, ...made); }
    finally { await closeAccounts(accounts); await rm(folder, { recursive: true, force: true }); await rm(profile, { recursive: true, force: true }); }
  }
});
