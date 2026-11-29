import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import { EMBED_APP_BRIDGE, EMBED_PROTOCOL, embedRoutes, type AppEmbedSession, type EmbedContent, type EmbedEntry, type EmbedFrameMessage, type EmbedGrant, type EmbedHostMessage, type EmbedWrite } from "../platform/core/src/embedding";
import { api, call, closeAccounts, PAGE, prepareAccounts, remove, visit } from "./support/accounts";

const originsKey = "workspace.embedOrigins";
let portal: Server;
let audience: string;

test.beforeAll(async () => {
  portal = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    response.end('<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0"></body></html>');
  });
  await new Promise<void>((ready) => portal.listen(0, "127.0.0.1", ready));
  audience = `http://127.0.0.1:${(portal.address() as AddressInfo).port}`;
});
test.afterAll(async () => { await new Promise<void>((closed) => portal.close(() => closed())); });

async function openFrame(page: Page, entry: EmbedEntry, grant: EmbedGrant) {
  await page.goto(audience);
  await page.evaluate(({ origin, entry, token, protocol, path }) => {
    const frame = document.createElement("iframe");
    frame.title = "Workspace";
    frame.style.cssText = "width:100%;height:96vh;border:0";
    const result = document.createElement("output");
    document.body.append(result);
    window.addEventListener("message", (event) => {
      if (event.origin !== origin || event.source !== frame.contentWindow || event.data?.protocol !== protocol) return;
      const message = event.data as EmbedFrameMessage;
      if (message.type === "ready" && message.entry === entry) frame.contentWindow!.postMessage({ protocol, type: "open", token }, origin);
      else result.textContent = JSON.stringify(message);
    });
    const url = new URL(path, origin);
    url.searchParams.set("parent", location.origin);
    frame.src = url.href;
    document.body.append(frame);
  }, { origin: PAGE, entry, token: grant.token, protocol: EMBED_PROTOCOL, path: embedRoutes.page(entry) });
  return page.frameLocator("iframe");
}

test("a portal picks a scoped file and opens its editor without signing in to the workspace home (AT-02)", async ({ browser }) => {
  test.setTimeout(150_000);
  const accounts = await prepareAccounts(browser);
  const [owner] = accounts;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.context().addCookies([{ name: "ambient_probe", value: "present", url: PAGE }]);
  const scopedHeaders: Promise<Record<string, string>>[] = [];
  page.on("request", (request) => {
    if (request.url().startsWith(PAGE + "/workspace-api/embed/")) scopedHeaders.push(request.allHeaders());
  });
  const setting = async () => (await call<{ key: string; own?: { value?: string[]; version: number } }[]>(owner, "admin.setting.list", { scope: "organization" })).find((row) => row.key === originsKey)!.own;
  const original = await setting();
  const allow = (value: string[] | undefined, version: number) => call(owner, "admin.setting.change", { key: originsKey, value, expectedVersion: version });
  try {
    await allow([...(original?.value ?? []), audience], original?.version ?? 0);
    const book = await call<{ id: string }>(owner, "office.document.create", { kind: "sheet", name: "Portal budget", rows: [["Original"]] });
    await call(owner, "office.document.create", { kind: "sheet", name: "Another budget" });
    const issue = (entry: EmbedEntry, access: "edit" | "read") =>
      call<EmbedGrant>(owner, "workspace.embed.issue", { audience, entry, access, resourceIds: [book.id] });
    const picker = await openFrame(page, "picker", await issue("picker", "read"));
    await expect(picker.getByRole("heading", { name: "Select a file" })).toBeVisible();
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      const geometry = await picker.locator(".emb-picker").evaluate((panel) => {
        const box = (selector: string) => Math.round(panel.querySelector(selector)!.getBoundingClientRect().height);
        const style = getComputedStyle(panel);
        return { viewport: panel.clientWidth, content: panel.scrollWidth, panelPadding: style.paddingInlineStart,
          searchHeight: box(".emb-search"), rowHeight: box(".emb-file"), tabsHeight: box(".emb-tabs"), textSize: style.fontSize, lineHeight: style.lineHeight };
      });
      expect(geometry.content).toBeLessThanOrEqual(geometry.viewport + 1);
      // Google Picker's measures (docs/ui/drive.md): the search pill, the tabs and a row are each 48px high.
      expect(geometry).toMatchObject({ searchHeight: 48, rowHeight: 48, tabsHeight: 48 });
      await test.info().attach(`picker-${viewport.width}.json`, { body: JSON.stringify(geometry), contentType: "application/json" });
    }
    await expect(picker.getByRole("button", { name: "Portal budget" })).toHaveCSS("font-weight", "500");
    await expect(picker.locator(".emb-search")).toHaveCSS("border-radius", "9999px");
    await expect(picker.getByRole("button", { name: "Another budget" })).toHaveCount(0);
    await picker.getByRole("searchbox").fill("unmatched");
    await expect(picker.getByRole("status")).toHaveText("No matching files.");
    await picker.getByRole("searchbox").fill("budget");
    await picker.getByRole("button", { name: "Portal budget" }).click();
    await picker.getByRole("button", { name: "Select", exact: true }).click();
    await expect(page.locator("output")).toContainText(book.id);
    await expect(page.locator("output")).toContainText('"type":"picked"');

    await page.setViewportSize({ width: 1440, height: 900 });
    const editable = await issue("editor", "edit");
    const editor = await openFrame(page, "editor", editable);
    await expect(editor.getByRole("status")).toHaveText("Editing", { timeout: 40_000 });
    await expect(editor.getByRole("heading", { name: "Portal budget" })).toBeVisible();
    await editor.locator('canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 76, y: 35 } });
    await page.keyboard.type("Saved from the portal");
    await page.keyboard.press("Enter");
    const reader = await issue("editor", "read");
    const content = async () => {
      const response = await page.request.get(new URL(embedRoutes.content, PAGE).href, { headers: { Authorization: `Bearer ${reader.token}`, "X-Workspace-Embed-Audience": audience } });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json() as Promise<EmbedContent>;
    };
    await expect.poll(async () => JSON.stringify((await content()).snapshot), { timeout: 25_000 }).toContain("Saved from the portal");
    await expect(page.locator("output")).toContainText('"type":"saved"', { timeout: 25_000 });
    // Hold an actual row insertion while the document is renamed. Then discard the successful
    // server response: re-sending that insert under a new batch ID would move the cell twice.
    const canvas = editor.locator('canvas[id^="univer-sheet-main-canvas_"]');
    const sent: EmbedWrite[] = [];
    const release = Promise.withResolvers<void>();
    await page.route(PAGE + embedRoutes.content, async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      sent.push(route.request().postDataJSON() as EmbedWrite);
      if (sent.length !== 1) return route.continue();
      await release.promise;
      const result = await route.fetch();
      expect(result.ok(), await result.text()).toBe(true);
      await route.abort("failed");
    });
    await canvas.evaluate((node) => { node.dataset.beforeRename = "true"; });
    const beforeInsert = await content();
    try {
      await canvas.click({ button: "right", position: { x: 76, y: 35 } });
      await editor.getByText("Insert", { exact: true }).first().hover();
      await editor.getByRole("button", { name: /rows above/i }).click({ position: { x: 12, y: 12 } });
      await expect.poll(() => sent.length).toBe(1);
      await call(owner, "drive.file.update", { id: book.id, name: "Renamed portal budget" });
      await expect(editor.getByRole("heading", { name: "Renamed portal budget" })).toBeVisible({ timeout: 15_000 });
      await expect(canvas).toHaveAttribute("data-before-rename", "true");
    } finally { release.resolve(); }
    await expect(editor.getByRole("status")).toContainText("Changes could not be saved.", { timeout: 15_000 });
    const afterInsert = await content();
    expect(afterInsert.revision).toBeGreaterThan(beforeInsert.revision);
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor.getByRole("status")).toHaveText("Saved", { timeout: 15_000 });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0].base).toBe(beforeInsert.revision);
    expect(sent[0].changeId).toMatch(/^[0-9a-f-]{36}$/);
    expect("mutations" in sent[0] && sent[0].mutations.some((change) => change.id === "sheet.mutation.insert-row")).toBe(true);
    const confirmed = await content();
    expect(confirmed.revision).toBe(afterInsert.revision);
    const workbook = confirmed.snapshot as { sheetOrder: string[]; sheets: Record<string, { cellData: Record<string, Record<string, { v: unknown }>> }> };
    const cells = workbook.sheets[workbook.sheetOrder[0]].cellData;
    expect(cells[1]?.[0]?.v).toBe("Saved from the portal");
    expect(cells[2]?.[0]?.v).toBeUndefined();
    await page.unroute(PAGE + embedRoutes.content);
    const viewer = await openFrame(page, "editor", reader);
    await expect(viewer.getByRole("status")).toHaveText("View only", { timeout: 40_000 });
    await expect(viewer.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    const earlier = await content();
    await viewer.locator('canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 76, y: 35 }, force: true });
    await page.keyboard.type("Read only");
    await page.keyboard.press("Enter");
    const refreshed = page.waitForResponse((response) => response.url() === PAGE + embedRoutes.session);
    await refreshed;
    expect((await content()).revision).toBe(earlier.revision);
    await expect(viewer.getByRole("navigation", { name: "Drive" })).toHaveCount(0);
    const seen = await Promise.all(scopedHeaders);
    expect(seen.length).toBeGreaterThan(2);
    for (const headers of seen) {
      expect(headers.cookie).toBeUndefined();
      expect(headers.authorization?.startsWith("Bearer ")).toBe(true);
      expect(headers["x-workspace-embed-audience"]).toBe(audience);
    }
    await allow(original?.value, (await setting())!.version);
    await expect(viewer.getByRole("alert")).toBeVisible({ timeout: 10_000 });
  } finally {
    try {
      const own = await setting();
      if (own?.value?.includes(audience)) await allow(original?.value, own.version);
    } finally { await page.close(); await closeAccounts(accounts); }
  }
});

/*
 * The embedded editor for apps (K5, MOD-02). A native app signed in for its person (K1) opens a file on the page's
 * mobile editor in a WebView: a phone-sized window with no cookie of the workspace, where the app has installed its
 * bridge (here Android's, `OpenWorkspace.postMessage`) and speaks to the page with `window.postMessage`.
 */
test("an app opens, edits and saves a document in its WebView without a browser session (K5)", async ({ browser }) => {
  test.setTimeout(180_000);
  const accounts = await prepareAccounts(browser);
  const [owner] = accounts;
  const DEVICE = "urn:ietf:params:oauth:grant-type:device_code";
  const form = (values: Record<string, string>) => ({ headers: { "Content-Type": "application/x-www-form-urlencoded" }, data: new URLSearchParams(values).toString() });
  const appName = `Workspace for Android ${Date.now()}`;
  let fileId: string | undefined;
  const contexts: import("@playwright/test").BrowserContext[] = [];
  try {
    // The app signs in for its person with a device code she confirms on the page (K1).
    const { client_id: client } = await (await owner.request.post(api("oauth/register"), { data: { client_name: appName, grant_types: [DEVICE, "refresh_token"] } })).json() as { client_id: string };
    const device = await (await owner.request.post(api("oauth/device"), form({ client_id: client, scope: "read write" }))).json() as { device_code: string; user_code: string };
    await visit(owner, "#/device");
    await owner.getByLabel("Enter the code shown on your device").fill(device.user_code);
    await owner.getByRole("button", { name: "Next", exact: true }).click();
    await owner.getByRole("button", { name: /^Allow everything these permissions cover / }).click();
    await expect(owner.getByRole("heading", { name: "You're signed in" })).toBeVisible();
    const tokens = await (await owner.request.post(api("oauth/token"), form({ grant_type: DEVICE, client_id: client, device_code: device.device_code }))).json() as { access_token: string };
    const native = await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${tokens.access_token}` } });
    contexts.push(native);
    const openSession = async (input: object) => {
      const response = await native.request.post(api("capabilities/identity.embed.session.create"), { data: input });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json() as Promise<AppEmbedSession>;
    };

    fileId = (await call<{ id: string }>(owner, "office.document.create", { kind: "doc", name: "Site visit notes", text: "Notes from the visit." })).id;
    const session = await openSession({ fileId });
    expect(session).toMatchObject({ entry: "editor", access: "edit", audience: `app:${client}`, page: embedRoutes.app });
    const reader = await openSession({ fileId, access: "read" });
    const content = async () => {
      const response = await native.request.get(new URL(embedRoutes.content, PAGE).href, { headers: { Authorization: `Bearer ${reader.token}`, "X-Workspace-Embed-Audience": reader.audience } });
      expect(response.ok(), await response.text()).toBe(true);
      return response.json() as Promise<EmbedContent>;
    };

    // The WebView: phone-sized, signed in to nothing, with the app's bridge.
    const webView = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    contexts.push(webView);
    await webView.addInitScript((bridge) => {
      const scope = window as unknown as Record<string, unknown> & { fromPage: unknown[] };
      scope.fromPage = [];
      scope[bridge] = { postMessage: (text: string) => scope.fromPage.push(JSON.parse(text)) };
    }, EMBED_APP_BRIDGE.android);
    const page = await webView.newPage();
    const scopedHeaders: Promise<Record<string, string>>[] = [];
    const unscoped: Promise<Record<string, string>>[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith(PAGE + "/workspace-api/embed/")) scopedHeaders.push(request.allHeaders());
      else if (request.url().startsWith(PAGE + "/workspace-api/")) unscoped.push(request.allHeaders());
    });
    const fromPage = () => page.evaluate(() => (window as unknown as { fromPage: EmbedFrameMessage[] }).fromPage);
    const types = async () => (await fromPage()).map((message) => message.type);
    const tell = (message: EmbedHostMessage) => page.evaluate((sent) => window.postMessage(sent, location.origin), message);

    await page.goto(PAGE + session.page);
    await expect.poll(types).toContain("ready");
    await tell({ protocol: EMBED_PROTOCOL, type: "open", token: session.token, audience: session.audience });
    const head = page.locator(".emb-editor header");
    await expect(head.getByRole("heading", { name: "Site visit notes" })).toBeVisible({ timeout: 40_000 });
    await expect(head.getByRole("status")).toHaveText("Editing", { timeout: 40_000 });
    // No shell: no Drive, no account; the way back is the phone editor's Back, 44×44 with 6px corners (docs/ui/editor.md).
    await expect(page.getByRole("navigation", { name: "Drive" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Account:/ })).toHaveCount(0);
    const back = head.getByRole("button", { name: "Close", exact: true });
    const geometry = await back.evaluate((button) => {
      const box = button.getBoundingClientRect();
      return { x: Math.round(box.x), width: Math.round(box.width), height: Math.round(box.height), radius: getComputedStyle(button).borderTopLeftRadius };
    });
    expect(geometry).toEqual({ x: 8, width: 44, height: 44, radius: "6px" });
    await test.info().attach("webview-editor-390.json", { body: JSON.stringify(geometry), contentType: "application/json" });
    await test.info().attach("webview-editor-390.png", { body: await page.screenshot(), contentType: "image/png" });

    // The person edits; the page saves by itself and tells the app.
    // The phone's document editor starts editing on a second tap at the text, which is drawn 48px into the canvas.
    await page.locator(".emb-canvas canvas").last().dblclick({ position: { x: 108, y: 48 } });
    await page.keyboard.press("End");
    await page.keyboard.type(" Seen on site");
    await expect.poll(async () => JSON.stringify((await content()).snapshot), { timeout: 30_000 }).toContain("Seen on site");
    await expect.poll(types, { timeout: 30_000 }).toContain("saved");

    // The app renews its session before it runs out: the editor stays open on the new credential.
    const renewed = await openSession({ fileId });
    await tell({ protocol: EMBED_PROTOCOL, type: "open", token: renewed.token, audience: renewed.audience });
    await page.keyboard.type(" again");
    await expect.poll(async () => JSON.stringify((await content()).snapshot), { timeout: 30_000 }).toContain("Seen on site again");
    await expect(head.getByRole("heading", { name: "Site visit notes" })).toBeVisible();

    // Back saves what is pending and tells the app it may close the WebView; so does the app's own close request.
    await back.tap();
    await expect.poll(async () => (await fromPage()).find((message) => message.type === "closed"), { timeout: 20_000 }).toMatchObject({ type: "closed", saved: true });
    await tell({ protocol: EMBED_PROTOCOL, type: "close" });
    await expect.poll(async () => (await fromPage()).filter((message) => message.type === "closed").length).toBe(2);

    // Every request for the file carried the session alone, and that session lists nothing of Drive. The page's other
    // reads, such as its language before a file is open, carry no cookie and nothing that would answer them.
    const seen = await Promise.all(scopedHeaders);
    expect(seen.length).toBeGreaterThan(2);
    for (const headers of seen) {
      expect(headers.cookie).toBeUndefined();
      expect(headers.authorization?.startsWith("Bearer owe_")).toBe(true);
      expect(headers["x-workspace-embed-audience"]).toBe(`app:${client}`);
    }
    for (const headers of await Promise.all(unscoped)) expect([headers.cookie, headers.authorization]).toEqual([undefined, undefined]);
    expect((await page.request.post(api("capabilities/drive.file.list"), { data: {}, headers: { Authorization: `Bearer ${renewed.token}` } })).status()).toBe(401);

    // The same address in a browser, with no app around it, waits for nobody.
    const plain = await webView.newPage();
    await webView.clearCookies();
    await plain.addInitScript((bridge) => { delete (window as unknown as Record<string, unknown>)[bridge]; }, EMBED_APP_BRIDGE.android);
    await plain.goto(PAGE + session.page);
    await expect(plain.getByRole("alert")).toHaveText("Open this file picker or editor from your company application.");

    // Taking the app's access away ends the session: the page says so and tells the app.
    const grants = await call<{ grant: string; app: string }[]>(owner, "identity.app.list");
    for (const { grant } of grants.filter((entry) => entry.app === client)) await call(owner, "identity.app.revoke", { grant });
    await expect(page.getByRole("alert")).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => (await fromPage()).some((message) => message.type === "error" && message.code === "unavailable")).toBe(true);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    try { if (fileId) await remove(owner, fileId); } finally { await closeAccounts(accounts); }
  }
});

test("GAT-32: a missing translated catalog preserves the embedded host check and the granted picker", async ({ browser }) => {
  const [owner] = await prepareAccounts(browser);
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 900 } });
  const files: string[] = [];
  const setting = async () => (await call<{ key: string; own?: { value: string[]; version: number } }[]>(owner, "admin.setting.list", { scope: "organization" })).find(row => row.key === originsKey)!.own;
  const previous = await setting();
  const allow = (value: string[] | undefined, expectedVersion: number) => call(owner, "admin.setting.change", { key: originsKey, value, expectedVersion });
  let installedOrigin = false, faults = 0;
  try {
    await page.route(PAGE + "/assets/zh-CN-*.js", async route => {
      const response = await route.fetch();
      if ((await response.text()).includes('"workspace.embedHostRequired"')) {
        faults++;
        await route.fulfill({ status: 503, body: "Unavailable" });
      } else await route.fulfill({ response });
    });
    await page.goto(new URL(embedRoutes.page("editor"), PAGE).href);
    await expect(page.getByRole("alert")).toHaveText("Open this file picker or editor from your company application.");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    const missing = await page.evaluate(() => (globalThis as unknown as { openWorkspaceMessages: { missing(): { id: string }[] } }).openWorkspaceMessages.missing().map(row => row.id));
    expect(missing).toContain("workspace.embedHostRequired");
    expect(missing).not.toContain("drive.moveToTrash");
    expect(faults).toBe(1);

    await allow([...(previous?.value ?? []), audience], previous?.version ?? 0);
    installedOrigin = true;
    for (const name of ["Granted catalog case", "Outside catalog case"]) {
      const file = await call<{ id: string }>(owner, "office.document.create", { kind: "sheet", name });
      files.push(file.id);
    }
    const grant = await call<EmbedGrant>(owner, "workspace.embed.issue", { audience, entry: "picker", access: "read", resourceIds: [files[0]] });
    const picker = await openFrame(page, "picker", grant);
    await expect(picker.getByRole("heading", { name: "Select a file" })).toBeVisible();
    await expect(picker.getByRole("button", { name: "Outside catalog case" })).toHaveCount(0);
    await picker.getByRole("button", { name: "Granted catalog case" }).click();
    await picker.getByRole("button", { name: "Select", exact: true }).click();
    await expect(page.locator("output")).toContainText(files[0]);
    expect(faults).toBeGreaterThan(1);

    await page.unrouteAll({ behavior: "wait" });
    await page.goto(new URL(embedRoutes.page("editor"), PAGE).href);
    await expect(page.getByRole("alert")).toHaveText("请从公司应用打开文件选择器或编辑器。");
  } finally {
    try {
      if (installedOrigin) await allow(previous?.value, (await setting())!.version);
      await remove(owner, ...files);
    } finally {
      try { await page.unrouteAll({ behavior: "wait" }); } finally { await closeAccounts([page, owner]); }
    }
  }
});
