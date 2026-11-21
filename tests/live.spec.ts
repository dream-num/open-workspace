import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { api, call, make, openTheOrganization, remove, signInAs, visit, workIn } from "./support/accounts";
import { actions, cell, menuItem, SERVER, startEmpty } from "./support/workspace";

/*
 * The live channel (K2): what one client changes reaches another at once, over one WebSocket per page, only for
 * someone who may read it, and a page that lost its connection is sent what it missed. What each connection was sent
 * is read from the server's test hook (/workspace-api/testing/live, with WORKSPACE_TESTING).
 */

const LOCAL = "http://127.0.0.1:4382";
interface Record { id: string; types: string[]; sent: { type: string; event?: { id: string; type: string; subject?: string } }[] }
const records = async (request: APIRequestContext, at: string) => (await (await request.get(at)).json()) as Record[];
/** Waits until this many of the caller's connections have subscribed to the files' events. */
async function subscribed(request: APIRequestContext, at: string, count = 1) {
  await expect.poll(async () => (await records(request, at)).filter((record) => record.types.includes("files.file.*")).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(count);
}
const entry = (page: Page, name: string) => cell(page, name);
/** Marks the page, so that a reload would show: the mark goes with it. */
const mark = (page: Page) => page.evaluate(() => { (window as unknown as { kept: boolean }).kept = true; });
const marked = (page: Page) => page.evaluate(() => (window as unknown as { kept?: boolean }).kept === true);

test("a file renamed in one page shows its new name in another, within a second and without a reload", async ({ browser, request }) => {
  await startEmpty({ request });
  const made = await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "doc", name: "Budget", parentId: null } });
  expect(made.status()).toBe(201);
  // Two browsers, so that nothing but the server connects them.
  const [one, two] = await Promise.all([0, 1].map(async () => (await browser.newContext()).newPage()));
  for (const page of [one, two]) {
    await page.goto(`${LOCAL}/#/files`);
    await expect(entry(page, "Budget")).toBeVisible();
  }
  await subscribed(request, `${SERVER}/workspace-api/testing/live`, 2);
  await mark(two);

  await actions(one, "Budget").click();
  await menuItem(one, "Rename").click();
  await one.getByLabel("Name", { exact: true }).fill("Budget 2027");
  await one.getByRole("button", { name: "OK", exact: true }).click();
  await expect(entry(one, "Budget 2027")).toBeVisible();
  await expect(entry(two, "Budget 2027")).toBeVisible({ timeout: 1_000 });
  await expect(entry(two, "Budget")).toHaveCount(0);
  expect(await marked(two)).toBe(true);
  await Promise.all([one, two].map((page) => page.context().close()));
});

test("Grace's page follows a file shared with her, and is sent nothing about one she may not read (AUTH-09)", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const [hedy, ada, grace] = await Promise.all([0, 1, 2].map(async () => (await browser.newContext()).newPage()));
  await openTheOrganization(hedy);
  await signInAs(ada, "Ada Lovelace");
  await signInAs(grace, "Grace Hopper");
  await Promise.all([ada, grace].map(workIn));
  const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;
  const shared = await make(ada, "doc", `Agenda ${stamp}`);
  const secret = await make(ada, "doc", `Salaries ${stamp}`);
  await call(ada, "drive.access.grant", { id: shared, subject: { kind: "user", id: graceId }, role: "viewer" });

  await visit(grace, "#/shared");
  await expect(entry(grace, `Agenda ${stamp}`)).toBeVisible();
  await subscribed(grace.request, api("testing/live"));
  await mark(grace);

  // Ada renames both: the one Grace may read changes on her page, and of the other her connection hears nothing.
  expect((await ada.request.patch(api(`files/${secret}`), { data: { name: `Salaries ${stamp} final` } })).ok()).toBe(true);
  expect((await ada.request.patch(api(`files/${shared}`), { data: { name: `Agenda ${stamp} final` } })).ok()).toBe(true);
  await expect(entry(grace, `Agenda ${stamp} final`)).toBeVisible({ timeout: 1_000 });
  expect(await marked(grace)).toBe(true);
  const sent = (await records(grace.request, api("testing/live"))).flatMap((record) => record.sent);
  expect(sent.filter((message) => message.event?.subject === shared).map((message) => message.event!.type)).toContain("files.file.changed");
  expect(sent.filter((message) => message.event?.subject === secret)).toEqual([]);
  expect(JSON.stringify(sent)).not.toContain(secret);

  await remove(ada, shared, secret);
  await Promise.all([hedy, ada, grace].map((page) => page.context().close()));
});

test("a page that lost its connection resumes after the last event it received, and is sent what it missed", async ({ page, request }) => {
  await startEmpty({ request });
  const id = (await (await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "doc", name: "Notes", parentId: null } })).json()).id as string;
  // The page's connections pass through here, so the test can cut one and read what the page asks for.
  const asked: string[] = [];
  const connections: { cut(): Promise<void> }[] = [];
  await page.routeWebSocket(/\/workspace-api\/live$/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => { asked.push(String(message)); server.send(message); });
    connections.push({ async cut() { await ws.close(); await server.close(); } });
  });
  await page.goto("/#/files");
  await expect(entry(page, "Notes")).toBeVisible();
  await subscribed(request, `${SERVER}/workspace-api/testing/live`);
  await mark(page);
  const rename = async (name: string) => expect((await request.patch(`${SERVER}/workspace-api/files/${id}`, { data: { name } })).ok()).toBe(true);
  await rename("Notes 1");
  await expect(entry(page, "Notes 1")).toBeVisible({ timeout: 1_000 });
  const last = (await records(request, `${SERVER}/workspace-api/testing/live`)).flatMap((record) => record.sent).findLast((message) => message.event?.subject === id)!.event!.id;

  // The connection drops; a change is made before the page reconnects, a second or so later.
  await connections[0].cut();
  await rename("Notes 2");
  await expect(entry(page, "Notes 2")).toBeVisible({ timeout: 10_000 });
  expect(connections.length).toBe(2);
  expect(asked.map((message) => JSON.parse(message))).toEqual([
    { type: "subscribe", types: ["files.file.*"] },
    { type: "subscribe", types: ["files.file.*"], after: last },
  ]);
  // The new connection was sent the change it missed, and nothing it had received already.
  const sent = (await records(request, `${SERVER}/workspace-api/testing/live`)).flatMap((record) => record.sent).filter((message) => message.event?.subject === id);
  expect(sent.map((message) => message.event!.type)).toEqual(["files.file.changed"]);
  expect(sent[0].event!.id).not.toBe(last);
  expect(await marked(page)).toBe(true);
});
