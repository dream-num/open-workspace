import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";

/*
 * What the end-to-end tests of the workspace share. Each part of the product has a file of its own next to
 * this folder, so that a change to one part adds to one file. playwright.config.ts starts what they run
 * against: the built page, and the workspace server that keeps the files.
 */

export const navigation = (page: Page, name: string) => page.getByRole("navigation", { name: "Main menu" }).getByRole("link", { name, exact: true });
/** A link of the Drive side column. */
export const side = (page: Page, name: string) => page.getByRole("navigation", { name: "Drive" }).getByRole("link", { name, exact: true });
/** A file or folder in Drive's grid layout. One click selects it and a double click opens it, as in Google Drive. */
export const cell = (page: Page, name: string) => page.getByRole("gridcell", { name, exact: true });
export const row = (page: Page, name: string) => page.getByRole("row", { name, exact: true });
/** A native document opens in its own tab while Drive keeps its current view. */
export async function openDriveDocument(target: Locator) {
  const [editor] = await Promise.all([target.page().waitForEvent("popup"), target.dblclick()]);
  return editor;
}
export const actions = (page: Page, name: string) => page.getByLabel(`Actions for ${name}`, { exact: true });
export const menuItem = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });
// The end-to-end tests run with the workspace server, which is where the files are then kept.
export const SERVER = `http://127.0.0.1:${process.env.PLAYWRIGHT_SERVER_PORT ?? 3010}`;
export const saved = (page: Page, timeout?: number) => expect(page.locator(".save-status")).toContainText("Saved to Drive", { timeout });
/** Removes leftover notifications and floating attention cards so prior specs in a shard cannot cover page controls. */
export async function clearAttention(request: APIRequestContext, server = SERVER) {
  const ids = new Set<string>();
  const notif = await request.post(`${server}/workspace-api/capabilities/notifications.notification.list`, { data: { limit: 100 } });
  if (notif.ok()) for (const entry of ((await notif.json()) as { notifications?: { id: string }[] }).notifications ?? []) ids.add(entry.id);
  const attn = await request.post(`${server}/workspace-api/capabilities/notifications.attention.list`, { data: { status: "todo", limit: 100 } });
  if (attn.ok()) for (const entry of ((await attn.json()) as { items?: { id: string }[] }).items ?? []) ids.add(entry.id);
  if (ids.size) await request.post(`${server}/workspace-api/capabilities/notifications.notification.remove`, { data: { ids: [...ids] } });
}

/** Each case starts from a workspace without files; its browser then moves in the sample files it starts with. */
export const startEmpty = async ({ request }: { request: APIRequestContext }) => {
  expect((await request.post(`${SERVER}/workspace-api/testing/reset`)).status()).toBe(204);
  await clearAttention(request);
};

const PRODUCT_ROUTES: Record<string, string> = {
  Drive: "#/", Docs: "#/doc", "Smart Docs": "#/smartdoc", Sheets: "#/sheet", Slides: "#/slide",
  "Smart Tables": "#/base", Whiteboard: "#/board", PDF: "#/pdf", Forms: "#/forms",
  Chat: "#/chat", Mail: "#/mail", Calendar: "#/calendar", Tasks: "#/tasks", Meet: "#/meet", Contacts: "#/contacts",
  Groups: "#/groups", Studio: "#/flows", Projects: "#/projects", Sites: "#/sites", Admin: "#/admin",
};

/** Goes from Drive to a product's home page through the active interface pack's workspace navigation. */
export async function openProduct(page: Page, name: string) {
  await page.goto("/");
  const rail = page.getByTestId("slack-rail");
  // The shell mounts asynchronously. A pinned app is absent from the overflow launcher.
  await rail.or(page.getByLabel("Apps")).first().waitFor({ state: "visible" });
  if (await rail.count()) {
    if (name === "Admin") {
      const topAdmin = page.getByTestId("slack-topbar-admin");
      if (await topAdmin.count()) { await topAdmin.click(); return; }
    }
    const onRail = rail.getByRole("link", { name, exact: true });
    if (await onRail.count()) {
      await onRail.click();
      return;
    }
    await rail.getByRole("button", { name: "Apps", exact: true }).click();
    const inMore = page.locator(".apps-card").getByRole("link", { name, exact: true });
    if (await inMore.count()) {
      await inMore.click();
      return;
    }
    if (PRODUCT_ROUTES[name]) {
      await page.goto(`/${PRODUCT_ROUTES[name]}`);
      return;
    }
  }
  await page.getByLabel("Apps").click();
  // Keep the fixture's page and its request hooks. The launcher popup itself is exercised in home.spec.ts.
  const tile = page.locator(".apps-card").getByRole("link", { name, exact: true });
  await expect(tile).toBeVisible();
  const href = await tile.evaluate(link => (link as HTMLAnchorElement).href);
  await page.keyboard.press("Escape");
  await page.goto(href);
}

/** Runs a menu entry by its visible path, for example `menu(page, "Insert", "Chart", "Column chart")`. */
export async function menu(page: Page, ...path: string[]) {
  const [top, ...rest] = path;
  await page.getByRole("menubar").getByRole("menuitem", { name: top, exact: true }).click();
  // Entries are matched by their label alone: the accessible name of some also carries the shortcut.
  for (const name of rest) await page.getByRole("menu").locator(".ow-menu-label").getByText(name, { exact: true }).last().click();
}
export const resource = (snapshot: { data: { resources?: { name: string; data: string }[] } }, name: string) =>
  snapshot.data.resources?.find((entry) => entry.name === name)?.data ?? "";

export async function downloadSnapshot(page: Page) {
  const pending = page.waitForEvent("download", { timeout: 20_000 });
  await menu(page, "File", "Download", "Univer snapshot (.univer.json)");
  const download = await pending;
  return JSON.parse(await readFile(await download.path(), "utf8"));
}

/** Calls a tool of the workspace's MCP endpoint, as a program does, and answers what it gave back. */
export async function tool(request: APIRequestContext, name: string, input: object, server = SERVER) {
  return JSON.parse((await (await request.post(`${server}/workspace-api/mcp`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
  })).json()).result.content[0].text);
}

/** A spreadsheet made by a program, for a case that is about what the page does with one. */
export async function madeSheet(request: APIRequestContext) {
  const tool = (name: string, input: object) => toolOf(request, name, input);
  const book = await tool("office_document_create", { kind: "sheet", name: "Budget", rows: [["Item", "Cost", "Qty", "Total"], ["Pens", 1.5, 10, "=B2*C2"]] });
  return { book, read: async (range: string) => (await tool("office_sheet_read", { id: book.id, range })).values[0][0], entry: async () => (await tool("drive_file_list", {})).find((file: { id: string }) => file.id === book.id) };
}

const toolOf = tool;

type Cells = Record<number, Record<number, { v?: unknown }>>;
/** The cells of a downloaded spreadsheet's first sheet. */
export const firstSheet = (snapshot: { data: { sheetOrder: string[]; sheets: Record<string, { cellData?: Cells }> } }): Cells =>
  snapshot.data.sheets[snapshot.data.sheetOrder[0]].cellData ?? {};
