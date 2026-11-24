import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import { EMBED_PROTOCOL, embedRoutes, type EmbedContent, type EmbedEntry, type EmbedFrameMessage, type EmbedGrant, type EmbedWrite } from "../platform/core/src/embedding";
import { call, closeAccounts, PAGE, prepareAccounts } from "./support/accounts";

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
